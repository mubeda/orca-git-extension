// End-to-end cache tests: Clear cache command (Task 6.3) and security/privacy (Task 6.4).
// Run from tests/: node cache-e2e.mjs
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const FAKE_ORCA = path.join(ROOT, 'fake-orca.mjs')
const FAKE_SSH = path.join(ROOT, 'fake-ssh.mjs')
const W = fs.mkdtempSync(path.join(os.tmpdir(), 'gitx-cache-e2e-'))
const gcfg = path.join(W, 'global.gitconfig')

const CLEAN_PATH = process.env.PATH.split(path.delimiter)
  .filter((d) => !['gh.exe', 'glab.exe', 'gh', 'glab'].some((b) => fs.existsSync(path.join(d, b))))
  .join(path.delimiter)

process.env.PATH = CLEAN_PATH
process.env.GIT_CONFIG_GLOBAL = gcfg
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GITX_NO_BROWSER = '1'
process.env.GIT_CONTROL_ORCA_BIN = FAKE_ORCA
process.env.GIT_CONTROL_SSH = FAKE_SSH
process.env.GIT_CONTROL_SSH_NO_MUX = '1'
delete process.env.GIT_CONTROL_GH_BIN
delete process.env.GIT_CONTROL_GLAB_BIN
for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'GLAB_TOKEN', 'CI_JOB_TOKEN', 'GLAB_CONFIG_DIR']) delete process.env[k]

function writeCreds(entries = []) {
  const lines = ['[user]', '\tname = T', '\temail = t@example.test', '[init]', '\tdefaultBranch = main']
  for (const { origin, user = 'u', token } of entries) {
    lines.push(`[credential "${origin}"]`)
    lines.push(`\thelper = "!f() { echo username=${user}; echo password=${token}; }; f"`)
  }
  fs.writeFileSync(gcfg, lines.join('\n') + '\n')
}
writeCreds()

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
let repoSeq = 0
function makeRepo(name, remoteUrl, provider) {
  const dir = path.join(W, `${name}-${++repoSeq}`)
  g(W, 'init', '-q', dir)
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n')
  g(dir, 'add', '.')
  g(dir, 'commit', '-qm', 'first')
  g(dir, 'remote', 'add', 'origin', remoteUrl)
  if (provider) g(dir, 'config', 'gitcontrol.provider', provider)
  return dir
}

let dirSeq = 0
const newCacheDir = (label) => path.join(W, `cache-${label}-${++dirSeq}`)

let importSeq = 0
async function startWorker({
  storage = new Map(),
  workspaces = [],
  withStatusBar = false,
  cacheDir,
  cacheOff = false,
  clock = () => Date.now(),
  inboxInterval = 60_000,
  onPost = null,
  env = {}
} = {}) {
  const prev = {}
  const setEnv = (k, v) => {
    if (!(k in prev)) prev[k] = process.env[k]
    if (v === undefined || v === null) delete process.env[k]
    else process.env[k] = String(v)
  }
  if (cacheOff) {
    setEnv('GITX_CACHE', 'off')
    setEnv('GITX_CACHE_DIR', undefined)
  } else {
    setEnv('GITX_CACHE', undefined)
    setEnv('GITX_CACHE_DIR', cacheDir || newCacheDir('run'))
  }
  setEnv('GITX_INBOX_INTERVAL', inboxInterval)
  for (const [k, v] of Object.entries(env)) setEnv(k, v)

  const handlers = {}
  const commands = {}
  const posts = []
  const barUpdates = []
  const logs = []
  const orca = {
    panels: {
      handle: (n, f) => (handlers[n] = f),
      post: (name, data) => {
        posts.push({ name, data })
        onPost?.(name, data)
      }
    },
    host: {
      has: (n) => {
        if (n === 'storage.get' || n === 'storage.set') return true
        if (withStatusBar && (n === 'statusBar.update' || n === 'workspace.list')) return true
        if (n === 'workspace.list' && workspaces.length > 0) return true
        return false
      },
      call: async (n, a) => {
        if (n === 'storage.get') return { value: storage.has(a.key) ? structuredClone(storage.get(a.key)) : undefined }
        if (n === 'storage.set') return (storage.set(a.key, structuredClone(a.value)), {})
        if (n === 'workspace.list') return { workspaces }
        if (n === 'statusBar.update') return (barUpdates.push(a), {})
        if (n === 'settings.get') return { settings: { notifyPullRequests: 'off' } }
        return {}
      }
    },
    commands: { register: (n, f) => (commands[n] = f) },
    events: { on() {} },
    log: (m) => logs.push(m)
  }

  const url = pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href + `?run=${++importSeq}`
  const mod = await import(url)
  mod._test.setNow(clock)
  mod.default(orca)
  await mod._test.ready
  return {
    mod,
    handlers,
    commands,
    posts,
    barUpdates,
    logs,
    cacheDir: process.env.GITX_CACHE_DIR,
    async stop() {
      await mod._test.stop()
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }
}

async function startGitLabServer(opts = {}) {
  const state = {
    requests: 0,
    rateLimit: false,
    retryAfter: '120',
    holdGate: null,
    heldCount: 0,
    onHold: null,
    mrs: opts.mrs || [
      {
        iid: 1,
        project_id: 42,
        title: 'First MR',
        state: 'opened',
        draft: false,
        author: { username: 'dev' },
        reviewers: [{ username: 'me' }],
        assignees: [],
        source_branch: 'feat-1',
        target_branch: 'main',
        sha: 'aaa1111',
        updated_at: '2026-12-10T10:00:00Z',
        created_at: '2026-12-10T09:00:00Z',
        web_url: '',
        references: { full: 'team/app!1' },
        head_pipeline: { status: 'success' },
        user: { can_merge: true }
      }
    ],
    pipelines: opts.pipelines || [
      {
        id: 100,
        status: 'success',
        ref: 'main',
        sha: 'aaa11112222',
        web_url: '',
        created_at: '2026-12-10T10:00:00Z',
        updated_at: '2026-12-10T10:01:00Z',
        source: 'push',
        user: { username: 'me', name: 'Me' }
      }
    ],
    diffText: opts.diffText || '@@ -1 +1 @@\n-old\n+new\n',
    jobLog: opts.jobLog || 'plain log line\n',
    holdPipeGate: null,
    onPipeHold: null,
    pipeListRequests: 0,
    failJobs: false,
    mrStatusAfterHold: null,
    mrFailOnce: false,
    mrUrlHits: new Map()
  }
  const server = http.createServer(async (req, res) => {
    req.resume()
    await new Promise((r) => req.on('end', r))
    state.requests++
    const u = new URL(req.url, 'http://127.0.0.1')
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (state.rateLimit) {
      res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': state.retryAfter })
      res.end('Retry later')
      return
    }
    let wasHeld = false
    if (state.holdGate && p.endsWith('/merge_requests')) {
      wasHeld = true
      state.heldCount++
      state.onHold?.()
      await state.holdGate
    }
    if (state.holdPipeGate && p.endsWith('/pipelines')) {
      state.onPipeHold?.()
      await state.holdPipeGate
    }
    const send = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (p === '/user') return send(200, { id: 1, username: 'me' })
    if (p === '/projects/team%2Fapp') return send(200, { id: 42, path_with_namespace: 'team/app', web_url: `http://${host}/team/app` })
    if (p === '/merge_requests' || p === '/projects/team%2Fapp/merge_requests' || p === '/projects/42/merge_requests') {
      const hitNum = (state.mrUrlHits.get(req.url) || 0) + 1
      state.mrUrlHits.set(req.url, hitNum)
      if ((wasHeld && state.mrStatusAfterHold) || (state.mrFailOnce && hitNum === 1)) {
        return send(state.mrStatusAfterHold || 500, { message: 'Temporary server error' })
      }
      const mrs = state.mrs.map((m) => ({ ...m, web_url: `http://${host}/team/app/-/merge_requests/${m.iid}` }))
      return send(200, mrs)
    }
    if (/\/merge_requests\/\d+$/.test(p)) {
      const m = state.mrs[0]
      return send(200, { ...m, description: 'MR body', web_url: `http://${host}/team/app/-/merge_requests/${m.iid}`, detailed_merge_status: 'mergeable' })
    }
    if (p.endsWith('/approvals')) return send(200, { approvals_required: 1, approved_by: [] })
    if (p.endsWith('/changes') || p.endsWith('/diffs')) {
      return send(200, { changes: [{ old_path: 'a.txt', new_path: 'a.txt', diff: state.diffText }], diff_refs: { base_sha: 'b', start_sha: 's', head_sha: 'h' } })
    }
    if (p.endsWith('/notes') || p.endsWith('/discussions') || p.endsWith('/commits')) return send(200, [])
    if (p.endsWith('/pipelines')) {
      state.pipeListRequests++
      const ps = state.pipelines.map((x) => ({ ...x, web_url: `http://${host}/team/app/-/pipelines/${x.id}` }))
      return send(200, ps)
    }
    if (/\/pipelines\/\d+$/.test(p)) {
      const x = state.pipelines[0]
      const done = x.status !== 'running' && x.status !== 'pending'
      return send(200, { ...x, user: { username: 'me', name: 'Me' }, duration: done ? 15 : null, finished_at: done ? x.updated_at : null })
    }
    if (/\/pipelines\/\d+\/jobs$/.test(p)) {
      if (state.failJobs) return send(500, { message: 'jobs endpoint temporarily down' })
      const x = state.pipelines[0]
      const jobStatus = x.status === 'running' || x.status === 'pending' ? x.status : 'success'
      return send(200, [{ id: 501, name: 'test', stage: 'test', status: jobStatus, duration: jobStatus === 'success' ? 12 : null, web_url: `http://${host}/team/app/-/jobs/501` }])
    }
    if (/\/jobs\/\d+\/trace$/.test(p)) {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end(state.jobLog)
      return
    }
    if (/\/repository\/commits\//.test(p)) return send(200, { id: 'aaa11112222', title: 'Commit subject' })
    send(200, [])
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const host = `127.0.0.1:${server.address().port}`
  return {
    host,
    origin: `http://${host}`,
    state,
    close: () => {
      server.closeAllConnections?.()
      return new Promise((r) => server.close(r))
    }
  }
}

function entryCount(cacheDir) {
  const dbPath = path.join(cacheDir, 'cache-v1.sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    return db.prepare('SELECT count(*) AS n FROM entries').get().n
  } finally {
    db.close()
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

async function until(fn, label, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('timed out: ' + label)
}

function awaitGate(gateP, reqP, label, ms = 5000) {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (fn, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      fn(val)
    }
    const timer = setTimeout(() => finish(reject, new Error(`timed out waiting for ${label} to reach gate`)), ms)
    gateP.then(
      () => finish(resolve),
      (e) => finish(reject, e)
    )
    reqP.then(
      (v) => finish(reject, new Error(`${label} settled before reaching gate: ${JSON.stringify(v?.items?.length ?? v)}`)),
      (e) => finish(reject, new Error(`${label} rejected before reaching gate: ${e?.message || e}`))
    )
  })
}

function withDeadline(promise, label, ms = 5000) {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (fn, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      fn(val)
    }
    const timer = setTimeout(() => finish(reject, new Error(`timed out waiting for ${label}`)), ms)
    Promise.resolve(promise).then(
      (v) => finish(resolve, v),
      (e) => finish(reject, e)
    )
  })
}

let fails = 0
async function check(name, fn) {
  try {
    await fn()
    console.log('PASS', name)
  } catch (e) {
    fails++
    console.log('FAIL', name, '\n    ', e.message)
  }
}

try {
  // 6.3(a) clear empties the file & 6.3(b) loads from the service afterwards
  await check('6.3a clear empties the file and 6.3b loads from the service afterwards', async () => {
    const srv = await startGitLabServer()
    const repo = makeRepo('gl-clear', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-clear-1' }])
    const cacheDir = newCacheDir('clear-ab')
    const w = await startWorker({ cacheDir, workspaces: [{ path: repo, name: 'app' }] })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 1, `expected 1 inbox item, got ${r1.items.length}`)
      const p1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(p1.items.length === 1, `expected 1 pipeline item, got ${p1.items.length}`)
      assert(entryCount(cacheDir) > 0, 'expected cached entries before clear')

      assert(typeof w.commands.clearCache === 'function', 'no command named clearCache was registered')
      w.posts.length = 0
      await w.commands.clearCache()
      assert(entryCount(cacheDir) === 0, `expected 0 rows in entries after clearCache, got ${entryCount(cacheDir)}`)
      const clearedPosts = w.posts.filter((p) => p.name === 'cache.cleared')
      assert(clearedPosts.length === 1, `expected 1 cache.cleared post, got ${clearedPosts.length}`)

      const reqBefore = srv.state.requests
      const r2 = await w.handlers['reviews.list']({ repo })
      assert(r2.cache?.fromCache === false, `expected fromCache === false after clear, got ${JSON.stringify(r2.cache)}`)
      assert(srv.state.requests > reqBefore, 'expected service requests after clear')
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // 6.3(c) clear during a hold
  await check('6.3c clear during a hold', async () => {
    const srv = await startGitLabServer()
    const repo = makeRepo('gl-hold', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-hold-1' }])
    const storage = new Map()
    const cacheDir = newCacheDir('clear-hold')
    const w = await startWorker({ storage, cacheDir, workspaces: [{ path: repo, name: 'app' }] })
    try {
      await w.handlers['reviews.list']({ repo })
      srv.state.rateLimit = true
      await w.handlers['reviews.list']({ repo, fresh: true })
      const holdsBefore = w.mod._test.budget.holds()
      assert(holdsBefore.some((h) => h.host === srv.host), 'expected active hold before clear')
      const storedBefore = JSON.stringify(storage.get('holds'))
      assert(storedBefore && storedBefore !== 'undefined', 'expected holds in storage')
      const reqBefore = srv.state.requests

      assert(typeof w.commands.clearCache === 'function', 'no command named clearCache was registered')
      await w.commands.clearCache()

      const holdsAfter = w.mod._test.budget.holds()
      assert(holdsAfter.some((h) => h.host === srv.host), 'hold disappeared from budget.holds() after clearCache')
      assert(JSON.stringify(storage.get('holds')) === storedBefore, `storage holds changed: ${storedBefore} -> ${JSON.stringify(storage.get('holds'))}`)
      assert(srv.state.requests === reqBefore, `server received ${srv.state.requests - reqBefore} request(s) during hold`)
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // 6.3(d) the login identity is kept
  await check('6.3d the login identity is kept', async () => {
    const srv = await startGitLabServer()
    const repo = makeRepo('gl-who', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-who-1' }])
    const storage = new Map()
    const cacheDir = newCacheDir('clear-who')
    const target = { kind: 'gitlab', host: srv.host, hostname: '127.0.0.1', protocol: 'http', path: 'team/app' }
    const w1 = await startWorker({ storage, cacheDir, workspaces: [{ path: repo, name: 'app' }] })
    let whoBefore
    try {
      whoBefore = await w1.mod._test.whoFor(target, 'git', repo)
      assert(typeof whoBefore === 'string' && whoBefore.length === 64, `bad whoBefore: ${whoBefore}`)
      assert(typeof w1.commands.clearCache === 'function', 'no command named clearCache was registered')
      await w1.commands.clearCache()
    } finally {
      await w1.stop()
    }
    const w2 = await startWorker({ storage, cacheDir, workspaces: [{ path: repo, name: 'app' }] })
    try {
      const whoAfter = await w2.mod._test.whoFor(target, 'git', repo)
      assert(whoAfter === whoBefore, `login identity changed after clear + restart: ${whoBefore} !== ${whoAfter}`)
    } finally {
      await w2.stop()
      await srv.close()
    }
  })

  // 6.3(g) status bar only (and during a hold keeps its count and sends nothing)
  await check('6.3g status bar only', async () => {
    const srv = await startGitLabServer()
    const repo = makeRepo('gl-bar', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-bar-1' }])
    const storage = new Map()
    const cacheDir = newCacheDir('clear-bar')
    const w = await startWorker({ storage, cacheDir, withStatusBar: true, workspaces: [{ path: repo, name: 'app' }] })
    try {
      await until(() => w.barUpdates.some((u) => u.id === 'reviews' && /MR\/PR 1\b/.test(u.text)), 'initial bar shows MR/PR 1')
      // Add a second MR on the server, then run clearCache with no panel request from the test
      srv.state.mrs.push({
        ...srv.state.mrs[0],
        iid: 2,
        title: 'Second MR',
        references: { full: 'team/app!2' }
      })
      w.barUpdates.length = 0
      assert(typeof w.commands.clearCache === 'function', 'no command named clearCache was registered')
      await w.commands.clearCache()
      assert(
        w.barUpdates.some((u) => u.id === 'reviews' && /MR\/PR 2\b/.test(u.text)),
        `expected status bar to update to MR/PR 2, got ${JSON.stringify(w.barUpdates.filter((u) => u.id === 'reviews'))}`
      )

      // Now trigger a hold: clearCache during a hold keeps its count and sends nothing
      srv.state.rateLimit = true
      await w.handlers['reviews.list']({ repo, fresh: true })
      assert(w.mod._test.budget.holds().some((h) => h.host === srv.host), 'expected active hold')
      const reqBefore = srv.state.requests
      w.barUpdates.length = 0
      await w.commands.clearCache()
      assert(srv.state.requests === reqBefore, `server received ${srv.state.requests - reqBefore} request(s) during hold`)
      const badBar = w.barUpdates.filter((u) => u.id === 'reviews' && !/MR\/PR 2\b/.test(u.text))
      assert(badBar.length === 0, `status bar lost its count during hold: ${JSON.stringify(badBar)}`)
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // 6.3(e) clear during a refresh (inbox and pipelines, no fixed wait)
  await check('6.3e clear during a refresh', async () => {
    const srv = await startGitLabServer()
    const repo = makeRepo('gl-inflight', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-inflight-1' }])
    const cacheDir = newCacheDir('clear-inflight')
    const w = await startWorker({ cacheDir, workspaces: [{ path: repo, name: 'app' }] })
    let release
    let releasePipe
    try {
      await w.handlers['reviews.list']({ repo })
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(entryCount(cacheDir) > 0, 'expected cached entries before refresh')

      srv.state.holdGate = new Promise((r) => (release = r))
      let heldHit
      const hitP = new Promise((r) => (heldHit = r))
      srv.state.onHold = heldHit

      srv.state.holdPipeGate = new Promise((r) => (releasePipe = r))
      let pipeHit
      const pipeHitP = new Promise((r) => (pipeHit = r))
      srv.state.onPipeHold = pipeHit

      const pipeInFlight = w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      await awaitGate(pipeHitP, pipeInFlight, '6.3e pipelines')
      const inFlight = w.handlers['reviews.list']({ repo, fresh: true })
      await awaitGate(hitP, inFlight, '6.3e reviews.list')

      assert(typeof w.commands.clearCache === 'function', 'no command named clearCache was registered')
      w.posts.length = 0
      await w.commands.clearCache()
      srv.state.holdGate = null
      srv.state.holdPipeGate = null
      release()
      releasePipe()

      const [rvRes, plRes] = await Promise.allSettled([inFlight, pipeInFlight])
      assert(
        rvRes.status === 'rejected' || !rvRes.value?.items?.length,
        `pre-clear reviews.list returned rows after clearCache: ${JSON.stringify(rvRes.value?.items?.length)}`
      )
      assert(
        plRes.status === 'rejected' || !plRes.value?.items?.length,
        `pre-clear pipelines returned rows after clearCache: ${JSON.stringify(plRes.value?.items?.length)}`
      )
      assert(entryCount(cacheDir) === 0, `expected 0 rows after released pre-clear refresh, got ${entryCount(cacheDir)}`)
      const changed = w.posts.filter((p) => p.name === 'reviews.changed' || p.name === 'pipelines.changed')
      assert(changed.length === 0, `unexpected changed post for pre-clear refresh: ${JSON.stringify(changed)}`)
    } finally {
      srv.state.holdGate = null
      srv.state.holdPipeGate = null
      release?.()
      releasePipe?.()
      await w.stop()
      await srv.close()
    }
  })

  // 6.3(e) HTTP 500 retry: a GitLab retry after Clear cache must not write login metadata to disk
  await check('6.3e-500 clear during GitLab 500 retry writes no login metadata', async () => {
    const srv = await startGitLabServer()
    const repo = makeRepo('gl-500-retry', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-retry-1' }])
    const cacheDir = newCacheDir('clear-500-retry')
    const w = await startWorker({ cacheDir, workspaces: [{ path: repo, name: 'app' }] })
    let release
    try {
      await w.handlers['reviews.list']({ repo })
      assert(entryCount(cacheDir) > 0, 'expected cached entries before refresh')

      srv.state.heldCount = 0
      srv.state.mrUrlHits.clear()
      srv.state.mrStatusAfterHold = 500
      srv.state.holdGate = new Promise((r) => (release = r))
      let heldHit
      const hitP = new Promise((r) => (heldHit = r))
      srv.state.onHold = () => {
        if (srv.state.heldCount >= 4) heldHit()
      }

      const inFlight = w.handlers['reviews.list']({ repo, fresh: true })
      await awaitGate(hitP, inFlight, '6.3e-500 GitLab refresh')

      await w.commands.clearCache()
      assert(entryCount(cacheDir) === 0, 'expected 0 entries immediately after clearCache')
      srv.state.holdGate = null
      release()

      const res = await inFlight.then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e })
      )
      assert(!res.ok || !res.v?.items?.length, `pre-clear 500 retry returned rows: ${JSON.stringify(res.v?.items?.length)}`)
      assert(entryCount(cacheDir) === 0, `expected 0 rows after GitLab 500 retry following clearCache, got ${entryCount(cacheDir)}`)
      const maxUrlHits = Math.max(0, ...srv.state.mrUrlHits.values())
      assert(maxUrlHits <= 1, `expected no post-clear retry of any MR URL, got hits=${JSON.stringify([...srv.state.mrUrlHits])}`)
    } finally {
      srv.state.holdGate = null
      release?.()
      await w.stop()
      await srv.close()
    }
  })

  // R4 clear during the GitLab 500 retry delay exercises the post-delay guard without a fixed wait
  await check('R4 clear during GitLab 500 retry wait sends no retry and writes no metadata', async () => {
    const srv = await startGitLabServer()
    const repo = makeRepo('gl-r4-wait', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-r4-1' }])
    const cacheDir = newCacheDir('clear-r4-wait')
    const w = await startWorker({ cacheDir, workspaces: [{ path: repo, name: 'app' }] })
    const origSetTimeout = globalThis.setTimeout
    const retryTimers = []
    try {
      await w.handlers['reviews.list']({ repo })
      assert(entryCount(cacheDir) > 0, 'expected cached entries before refresh')

      srv.state.mrUrlHits.clear()
      srv.state.mrFailOnce = true
      let allWaiting
      const retryWaitP = new Promise((r) => (allWaiting = r))
      globalThis.setTimeout = (fn, ms, ...args) => {
        if (ms === 800) {
          retryTimers.push(() => fn(...args))
          if (retryTimers.length >= 4) allWaiting()
          return 0
        }
        return origSetTimeout(fn, ms, ...args)
      }

      const inFlight = w.handlers['reviews.list']({ repo, fresh: true })
      await awaitGate(retryWaitP, inFlight, 'R4 GitLab retry wait')
      globalThis.setTimeout = origSetTimeout

      await w.commands.clearCache()
      assert(entryCount(cacheDir) === 0, 'expected 0 entries immediately after clearCache')
      while (retryTimers.length) retryTimers.shift()()

      const res = await inFlight.then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e })
      )
      assert(!res.ok || !res.v?.items?.length, `pre-clear retry after wait returned rows: ${JSON.stringify(res.v?.items?.length)}`)
      assert(entryCount(cacheDir) === 0, `expected 0 rows after clear during retry wait, got ${entryCount(cacheDir)}`)
      const maxUrlHits = Math.max(0, ...srv.state.mrUrlHits.values())
      assert(maxUrlHits <= 1, `expected no post-clear retry after wait, got hits=${JSON.stringify([...srv.state.mrUrlHits])}`)
    } finally {
      globalThis.setTimeout = origSetTimeout
      while (retryTimers.length) retryTimers.shift()()
      await w.stop()
      await srv.close()
    }
  })

  // C2 CLI pipelines request cleared while awaiting cliIdentityStillMatches returns no rows (forced and light)
  await check('C2 CLI pipelines clear during cliIdentityStillMatches returns no rows', async () => {
    let configCalls = 0
    let apiCalls = 0
    let holdOnConfigCall = 0
    let cliIdGate = null
    let onCliIdHold = null
    const ctrl = http.createServer(async (req, res) => {
      req.resume()
      await new Promise((r) => req.on('end', r))
      const u = new URL(req.url, 'http://127.0.0.1')
      if (u.pathname === '/api-call') {
        apiCalls++
        res.writeHead(200)
        res.end('ok')
        return
      }
      if (u.pathname === '/config-user') {
        configCalls++
        if (holdOnConfigCall > 0 && configCalls === holdOnConfigCall && cliIdGate) {
          onCliIdHold?.()
          await cliIdGate
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('ana\n')
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => ctrl.listen(0, '127.0.0.1', r))
    const ctrlOrigin = `http://127.0.0.1:${ctrl.address().port}`
    const fakeGh = path.join(W, 'fake-gh-c2.mjs')
    fs.writeFileSync(
      fakeGh,
      `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('gh version 2.60.0'); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in to github.com as ana'); process.exit(0) }
if (args[0] === 'config' && args[1] === 'get' && args[2] === 'user') {
  const r = await fetch(${JSON.stringify(ctrlOrigin + '/config-user')})
  process.stdout.write(await r.text())
  process.exit(0)
}
if (args[0] === 'api') {
  await fetch(${JSON.stringify(ctrlOrigin + '/api-call')})
  const out = {
    workflow_runs: [
      {
        id: 701,
        name: 'CI',
        display_title: 'CLI pipeline row',
        status: 'completed',
        conclusion: 'success',
        head_branch: 'main',
        head_sha: 'deadbeef1234',
        event: 'push',
        actor: { login: 'ana' },
        run_started_at: '2026-12-10T10:00:00Z',
        created_at: '2026-12-10T10:00:00Z',
        updated_at: '2026-12-10T10:01:00Z',
        html_url: 'https://github.com/team/app/actions/runs/701'
      }
    ]
  }
  process.stdout.write(JSON.stringify(out))
  process.exit(0)
}
process.exit(1)
`,
      { mode: 0o755 }
    )
    const repo = makeRepo('gh-cli-c2', 'https://github.com/team/app.git', 'github')
    writeCreds()
    const cacheDir = newCacheDir('clear-cli-c2')
    const w = await startWorker({
      cacheDir,
      workspaces: [{ path: repo, name: 'app' }],
      env: { GIT_CONTROL_GH_BIN: fakeGh }
    })
    const activeReleases = []
    const makeGate = () => {
      let rel
      const p = new Promise((r) => (rel = r))
      activeReleases.push(rel)
      return [p, rel]
    }
    try {
      const seed = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(seed.items.length === 1, `expected 1 seeded CLI pipeline, got ${seed.items.length}`)

      configCalls = 0
      apiCalls = 0
      holdOnConfigCall = 0
      const probeForced = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(probeForced.items.length === 1, `expected 1 forced CLI pipeline, got ${probeForced.items.length}`)
      const forcedLastConfig = configCalls
      assert(forcedLastConfig >= 2, `expected at least 2 config get user calls on forced CLI pipelines, got ${forcedLastConfig}`)

      configCalls = 0
      apiCalls = 0
      holdOnConfigCall = forcedLastConfig
      let releaseForced
      ;[cliIdGate, releaseForced] = makeGate()
      let hitForced
      const hitForcedP = new Promise((r) => (hitForced = r))
      onCliIdHold = hitForced

      const forcedP = w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      await awaitGate(hitForcedP, forcedP, 'C2 forced cliIdentityStillMatches')
      assert(apiCalls === 1, `expected forced CLI pipelines to hold after api fetch, got apiCalls=${apiCalls}`)
      await w.commands.clearCache()
      cliIdGate = null
      releaseForced()
      const forcedRes = await forcedP.then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e })
      )
      assert(!forcedRes.ok || !forcedRes.v?.items?.length, `forced CLI pipelines returned rows after clear during identity check: ${JSON.stringify(forcedRes.v?.items?.length)}`)
      assert(entryCount(cacheDir) === 0, `expected 0 entries after forced CLI clear, got ${entryCount(cacheDir)}`)
      assert(configCalls === forcedLastConfig, `expected held call ${forcedLastConfig} to be the last config get user call for forced request, got ${configCalls}`)

      configCalls = 0
      apiCalls = 0
      holdOnConfigCall = 0
      const probeLight = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, light: true, fresh: true } })
      assert(probeLight.items.length === 1, `expected 1 light CLI pipeline, got ${probeLight.items.length}`)
      const lightLastConfig = configCalls
      assert(lightLastConfig >= 2, `expected at least 2 config get user calls on light CLI pipelines, got ${lightLastConfig}`)

      configCalls = 0
      apiCalls = 0
      holdOnConfigCall = lightLastConfig
      let releaseLight
      ;[cliIdGate, releaseLight] = makeGate()
      let hitLight
      const hitLightP = new Promise((r) => (hitLight = r))
      onCliIdHold = hitLight

      const lightP = w.handlers.git({ op: 'pipelines', repo, args: { all: true, light: true, fresh: true } })
      await awaitGate(hitLightP, lightP, 'C2 light cliIdentityStillMatches')
      assert(apiCalls === 1, `expected light CLI pipelines to hold after api fetch, got apiCalls=${apiCalls}`)
      await w.commands.clearCache()
      cliIdGate = null
      releaseLight()
      const lightRes = await lightP.then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e })
      )
      assert(!lightRes.ok || !lightRes.v?.items?.length, `light CLI pipelines returned rows after clear during identity check: ${JSON.stringify(lightRes.v?.items?.length)}`)
      assert(configCalls === lightLastConfig, `expected held call ${lightLastConfig} to be the last config get user call for light request, got ${configCalls}`)
    } finally {
      cliIdGate = null
      while (activeReleases.length) activeReleases.pop()()
      await w.stop()
      ctrl.closeAllConnections?.()
      await new Promise((r) => ctrl.close(r))
    }
  })

  // R2 queued forgeApi request with explicit startClearGen aborts at dispatch after Clear cache; unguarded callers still run
  await check('R2 queued request aborts at dispatch after Clear cache while unguarded caller runs', async () => {
    const srv = await startGitLabServer({ jobLog: 'queued-job-log-ok\n' })
    const repo = makeRepo('gl-r2-queue', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-r2-1' }])
    const cacheDir = newCacheDir('clear-r2-queue')
    let w = null
    let origRun = null
    let onQueued = null
    let release = null
    try {
      w = await startWorker({ cacheDir, workspaces: [{ path: repo, name: 'app' }] })
      origRun = w.mod._test.budget.run
      w.mod._test.budget.run = (host, fn, opts) => {
        const wasFull = w.mod._test.budget.inFlight(host) >= 4
        const p = origRun.call(w.mod._test.budget, host, fn, opts)
        if (wasFull) onQueued?.()
        return p
      }

      await w.handlers['reviews.list']({ repo })
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })

      srv.state.heldCount = 0
      srv.state.holdGate = new Promise((r) => (release = r))
      let heldHit
      const hitP = new Promise((r) => (heldHit = r))
      srv.state.onHold = () => {
        if (srv.state.heldCount >= 4) heldHit()
      }

      const rvP = w.handlers['reviews.list']({ repo, fresh: true })
      await awaitGate(hitP, rvP, 'R2 fill 4 host slots')

      srv.state.pipeListRequests = 0
      let queuedCount = 0
      let bothQueued
      const bothQueuedP = new Promise((r) => (bothQueued = r))
      onQueued = () => {
        if (++queuedCount >= 2) bothQueued()
      }

      const pipeP = w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      const logP = w.handlers.git({ op: 'jobLog', repo, args: { id: 501 } })
      await awaitGate(bothQueuedP, Promise.race([pipeP, logP]), 'R2 queue pipelines and jobLog')

      await w.commands.clearCache()
      srv.state.holdGate = null
      release()

      const [pipeRes, logRes] = await withDeadline(
        Promise.all([
          pipeP.then(
            (v) => ({ ok: true, v }),
            (e) => ({ ok: false, e })
          ),
          logP.then(
            (v) => ({ ok: true, v }),
            (e) => ({ ok: false, e })
          )
        ]),
        'R2 queued jobs after release'
      )
      await withDeadline(rvP.catch(() => {}), 'R2 held reviews after release')
      assert(srv.state.pipeListRequests === 0, `expected 0 queued /pipelines fetches after clearCache, got ${srv.state.pipeListRequests}`)
      assert(!pipeRes.ok, `expected queued pipelines request to abort after clearCache, got ${JSON.stringify(pipeRes.v?.items?.length)}`)
      assert(logRes.ok && String(logRes.v?.log ?? logRes.v ?? '').includes('queued-job-log-ok'), `expected unguarded jobLog to succeed after clearCache, got ${JSON.stringify(logRes)}`)
    } finally {
      onQueued = null
      if (w && origRun) w.mod._test.budget.run = origRun
      srv.state.holdGate = null
      release?.()
      try {
        if (w) await w.stop()
      } finally {
        await srv.close()
      }
    }
  })

  // F5 queued forgeCli request with explicit startClearGen aborts before spawning the CLI tool after Clear cache
  await check('F5 queued CLI request aborts at dispatch after Clear cache while unguarded caller runs', async () => {
    let runsCalls = 0
    let heldRuns = 0
    let runsGate = null
    let onRunsHold = null
    const ctrl = http.createServer(async (req, res) => {
      req.resume()
      await new Promise((r) => req.on('end', r))
      const u = new URL(req.url, 'http://127.0.0.1')
      if (u.pathname === '/runs') {
        runsCalls++
        if (runsGate) {
          heldRuns++
          onRunsHold?.()
          await runsGate
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            workflow_runs: [
              {
                id: 702,
                name: 'CI',
                display_title: 'CLI queued run',
                status: 'completed',
                conclusion: 'success',
                head_branch: 'main',
                head_sha: 'feedface1234',
                event: 'push',
                actor: { login: 'ana' },
                run_started_at: '2026-12-10T10:00:00Z',
                created_at: '2026-12-10T10:00:00Z',
                updated_at: '2026-12-10T10:01:00Z',
                html_url: 'https://github.com/team/app/actions/runs/702'
              }
            ]
          })
        )
        return
      }
      if (u.pathname === '/log') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('cli-queued-log-ok\n')
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => ctrl.listen(0, '127.0.0.1', r))
    const ctrlOrigin = `http://127.0.0.1:${ctrl.address().port}`
    const fakeGh = path.join(W, 'fake-gh-f5.mjs')
    fs.writeFileSync(
      fakeGh,
      `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('gh version 2.60.0'); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in to github.com as ana'); process.exit(0) }
if (args[0] === 'config' && args[1] === 'get' && args[2] === 'user') { console.log('ana'); process.exit(0) }
if (args[0] === 'api') {
  const isLog = args.some((a) => a.includes('/logs'))
  const r = await fetch(${JSON.stringify(ctrlOrigin)} + (isLog ? '/log' : '/runs'))
  process.stdout.write(await r.text())
  process.exit(0)
}
process.exit(1)
`,
      { mode: 0o755 }
    )
    const repo = makeRepo('gh-cli-f5', 'https://github.com/team/app.git', 'github')
    writeCreds()
    const cacheDir = newCacheDir('clear-cli-f5')
    let w = null
    let origRun = null
    let onQueued = null
    let releaseRuns = null
    try {
      w = await startWorker({
        cacheDir,
        workspaces: [{ path: repo, name: 'app' }],
        env: { GIT_CONTROL_GH_BIN: fakeGh }
      })
      origRun = w.mod._test.budget.run
      w.mod._test.budget.run = (host, fn, opts) => {
        const wasFull = w.mod._test.budget.inFlight(host) >= 4
        const p = origRun.call(w.mod._test.budget, host, fn, opts)
        if (wasFull) onQueued?.()
        return p
      }

      const seed = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(seed.items.length === 1, `expected 1 seeded CLI pipeline, got ${seed.items.length}`)

      heldRuns = 0
      runsGate = new Promise((r) => (releaseRuns = r))
      let slotsFilled
      const slotsFilledP = new Promise((r) => (slotsFilled = r))
      onRunsHold = () => {
        if (heldRuns >= 4) slotsFilled()
      }

      const fillers = ['b1', 'b2', 'b3', 'b4'].map((branch) => w.handlers.git({ op: 'pipelines', repo, args: { branch } }))
      await awaitGate(slotsFilledP, Promise.race(fillers), 'F5 fill 4 github.com CLI slots')

      const runsBeforeQueue = runsCalls
      let queuedCount = 0
      let bothQueued
      const bothQueuedP = new Promise((r) => (bothQueued = r))
      onQueued = () => {
        if (++queuedCount >= 2) bothQueued()
      }

      const pipeP = w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      const logP = w.handlers.git({ op: 'jobLog', repo, args: { id: 702 } })
      await awaitGate(bothQueuedP, Promise.race([pipeP, logP]), 'F5 queue CLI pipelines and jobLog')

      await w.commands.clearCache()
      runsGate = null
      releaseRuns()

      const [pipeRes, logRes] = await withDeadline(
        Promise.all([
          pipeP.then(
            (v) => ({ ok: true, v }),
            (e) => ({ ok: false, e })
          ),
          logP.then(
            (v) => ({ ok: true, v }),
            (e) => ({ ok: false, e })
          )
        ]),
        'F5 queued CLI jobs after release'
      )
      await withDeadline(Promise.allSettled(fillers), 'F5 filler CLI jobs after release')
      assert(runsCalls === runsBeforeQueue, `expected 0 post-clear queued gh api runs calls, got ${runsCalls - runsBeforeQueue}`)
      assert(!pipeRes.ok, `expected queued CLI pipelines to abort after clearCache, got ${JSON.stringify(pipeRes.v?.items?.length)}`)
      assert(logRes.ok && String(logRes.v?.log ?? logRes.v ?? '').includes('cli-queued-log-ok'), `expected unguarded CLI jobLog to succeed after clearCache, got ${JSON.stringify(logRes)}`)
    } finally {
      onQueued = null
      if (w && origRun) w.mod._test.budget.run = origRun
      runsGate = null
      releaseRuns?.()
      try {
        if (w) await w.stop()
      } finally {
        ctrl.closeAllConnections?.()
        await new Promise((r) => ctrl.close(r))
      }
    }
  })

  // B2 pipelines.watch with cache off answers at: null so two visible panels do not ping-pong
  await check('B2 pipelines.watch: cache off answers at: null (two panels stay at 2 requests)', async () => {
    const srv = await startGitLabServer()
    const repo = makeRepo('gl-cache-off', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-off-1' }])
    let t = 1_700_000_000_000
    const w = await startWorker({ cacheOff: true, clock: () => t, workspaces: [{ path: repo, name: 'app' }] })
    try {
      t += 1000
      const a1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      let shownA = a1.cache?.at ?? null
      t += 1000
      const b1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      let shownB = b1.cache?.at ?? null
      assert(srv.state.pipeListRequests === 2, `expected 2 initial list requests, got ${srv.state.pipeListRequests}`)

      for (let round = 1; round <= 3; round++) {
        t += 10_000
        const wa = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'sidebar' })
        assert(wa?.ok === true && wa.at === null, `round ${round} sidebar watch expected at: null with cache off, got ${JSON.stringify(wa)}`)
        if (wa.at != null && shownA != null && wa.at !== shownA) {
          const r = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
          shownA = r.cache?.at ?? null
        }
        const wb = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab' })
        assert(wb?.ok === true && wb.at === null, `round ${round} tab watch expected at: null with cache off, got ${JSON.stringify(wb)}`)
        if (wb.at != null && shownB != null && wb.at !== shownB) {
          const r = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
          shownB = r.cache?.at ?? null
        }
      }
      assert(srv.state.pipeListRequests === 2, `expected 2 list requests after 3 ping rounds, got ${srv.state.pipeListRequests}`)
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // C3 cache off, unchanged running pipeline: several watch ticks give no post
  await check('C3 cache off: unchanged watch ticks post nothing', async () => {
    const srv = await startGitLabServer({
      pipelines: [
        {
          id: 201,
          status: 'running',
          ref: 'main',
          sha: 'aaa11112222',
          web_url: '',
          created_at: '2026-12-10T10:00:00Z',
          updated_at: '2026-12-10T10:01:00Z',
          source: 'push',
          user: { username: 'me', name: 'Me' }
        }
      ]
    })
    const repo = makeRepo('gl-c3-unchanged', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-c3-u1' }])
    let t = 1_700_000_000_000
    const w = await startWorker({ cacheOff: true, clock: () => t, workspaces: [{ path: repo, name: 'app' }] })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0]?.state === 'running', `expected running initially, got ${r1.items[0]?.state}`)
      const wa = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-u' })
      assert(wa?.ok === true && wa.at === null, `expected at: null with cache off, got ${JSON.stringify(wa)}`)

      const reqsBefore = srv.state.pipeListRequests
      w.posts.length = 0
      for (let tick = 1; tick <= 3; tick++) {
        t += 15_000
        await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-u' })
        await w.mod._test.tickWatch()
      }
      assert(srv.state.pipeListRequests === reqsBefore + 3, `expected 3 watch list fetches, got ${srv.state.pipeListRequests - reqsBefore}`)
      const posts = w.posts.filter((p) => p.name === 'pipelines.changed')
      assert(posts.length === 0, `expected 0 pipelines.changed posts when unchanged, got ${JSON.stringify(posts)}`)
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // C3 cache off, running pipeline changes to passed: watch tick posts once, panel read gets passed without posting again
  await check('C3 cache off: running pipeline finishing posts pipelines.changed once', async () => {
    const srv = await startGitLabServer({
      pipelines: [
        {
          id: 202,
          status: 'running',
          ref: 'main',
          sha: 'aaa11112222',
          web_url: '',
          created_at: '2026-12-10T10:00:00Z',
          updated_at: '2026-12-10T10:01:00Z',
          source: 'push',
          user: { username: 'me', name: 'Me' }
        }
      ]
    })
    const repo = makeRepo('gl-c3-finish', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-c3-f1' }])
    let t = 1_700_000_000_000
    const w = await startWorker({ cacheOff: true, clock: () => t, workspaces: [{ path: repo, name: 'app' }] })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0]?.state === 'running', `expected running initially, got ${r1.items[0]?.state}`)
      const wa = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-f' })
      assert(wa?.ok === true && wa.at === null, `expected at: null with cache off, got ${JSON.stringify(wa)}`)

      srv.state.pipelines[0].status = 'success'
      srv.state.pipelines[0].updated_at = '2026-12-10T10:02:00Z'
      w.posts.length = 0
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-f' })
      await w.mod._test.tickWatch()

      const changedPosts = w.posts.filter((p) => p.name === 'pipelines.changed' && p.data?.repo === repo)
      assert(changedPosts.length === 1, `expected 1 pipelines.changed post when running finished with cache off, got ${JSON.stringify(w.posts)}`)

      w.posts.length = 0
      const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r2.items[0]?.state === 'passed', `expected passed after reload, got ${r2.items[0]?.state}`)
      assert(w.posts.filter((p) => p.name === 'pipelines.changed').length === 0, `panel list request must not post pipelines.changed: ${JSON.stringify(w.posts)}`)

      const reqsAfterDone = srv.state.pipeListRequests
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-f' })
      await w.mod._test.tickWatch()
      assert(srv.state.pipeListRequests === reqsAfterDone, `expected watch to stop after finish, got ${srv.state.pipeListRequests - reqsAfterDone} extra list requests`)
      assert(w.posts.filter((p) => p.name === 'pipelines.changed').length === 0, 'unexpected post after pipeline finished')
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // F7 failed jobs request on one tick and recovery on the next must not post when statuses are unchanged
  await check('F7 watch signature ignores failed jobs fetch and recovery when statuses stay fixed', async () => {
    const srv = await startGitLabServer({
      pipelines: [
        {
          id: 203,
          status: 'running',
          ref: 'main',
          sha: 'aaa11112222',
          web_url: '',
          created_at: '2026-12-10T10:00:00Z',
          updated_at: '2026-12-10T10:01:00Z',
          source: 'push',
          user: { username: 'me', name: 'Me' }
        }
      ]
    })
    const repo = makeRepo('gl-f7-jobs', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-f7-1' }])
    let t = 1_700_000_000_000
    const w = await startWorker({ cacheOff: true, clock: () => t, workspaces: [{ path: repo, name: 'app' }] })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0]?.state === 'running' && r1.items[0]?.stages?.length === 1, `expected running row with stage, got ${JSON.stringify(r1.items[0])}`)
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-f7' })

      w.posts.length = 0
      srv.state.failJobs = true
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-f7' })
      await w.mod._test.tickWatch()

      srv.state.failJobs = false
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-f7' })
      await w.mod._test.tickWatch()

      const posts = w.posts.filter((p) => p.name === 'pipelines.changed')
      assert(posts.length === 0, `expected 0 pipelines.changed posts across transient jobs failure and recovery, got ${JSON.stringify(posts)}`)
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // F1 second panel reading after pipeline passes must still notify the first watching panel
  await check('F1 second panel stopping watch still posts pipelines.changed for first panel', async () => {
    const srv = await startGitLabServer({
      pipelines: [
        {
          id: 204,
          status: 'running',
          ref: 'main',
          sha: 'aaa11112222',
          web_url: '',
          created_at: '2026-12-10T10:00:00Z',
          updated_at: '2026-12-10T10:01:00Z',
          source: 'push',
          user: { username: 'me', name: 'Me' }
        }
      ]
    })
    const repo = makeRepo('gl-f1-second', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-f1-1' }])
    let t = 1_700_000_000_000
    const w = await startWorker({ cacheOff: true, clock: () => t, workspaces: [{ path: repo, name: 'app' }] })
    try {
      const a1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(a1.items[0]?.state === 'running', `expected panel A running initially, got ${a1.items[0]?.state}`)
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'panel-a' })

      srv.state.pipelines[0].status = 'success'
      srv.state.pipelines[0].updated_at = '2026-12-10T10:02:00Z'
      w.posts.length = 0
      t += 5_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'panel-b' })
      const b1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(b1.items[0]?.state === 'passed', `expected panel B passed, got ${b1.items[0]?.state}`)

      const postsForA = w.posts.filter((p) => p.name === 'pipelines.changed' && p.data?.repo === repo)
      assert(postsForA.length === 1, `expected 1 pipelines.changed post for watching panel A, got ${JSON.stringify(w.posts)}`)

      w.posts.length = 0
      const a2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(a2.items[0]?.state === 'passed', `expected panel A passed after reload, got ${a2.items[0]?.state}`)
      assert(w.posts.filter((p) => p.name === 'pipelines.changed').length === 0, `follow-up read must not post again: ${JSON.stringify(w.posts)}`)
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // F1 two panels answering every pipelines.changed stay bounded (1 post, 3 list requests after 1 change; 0 posts when unchanged)
  await check('F1 two panels answering every post stay bounded with no loop', async () => {
    const srv = await startGitLabServer({
      pipelines: [
        {
          id: 205,
          status: 'running',
          ref: 'main',
          sha: 'aaa11112222',
          web_url: '',
          created_at: '2026-12-10T10:00:00Z',
          updated_at: '2026-12-10T10:01:00Z',
          source: 'push',
          user: { username: 'me', name: 'Me' }
        }
      ]
    })
    const repo = makeRepo('gl-f1-loop', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-f1-2' }])
    let t = 1_700_000_000_000
    const w = await startWorker({ cacheOff: true, clock: () => t, workspaces: [{ path: repo, name: 'app' }] })
    try {
      let stateA = (await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })).items[0]?.state
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'panel-a' })
      let stateB = (await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })).items[0]?.state
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'panel-b' })
      assert(stateA === 'running' && stateB === 'running', `expected both panels running, got ${stateA}/${stateB}`)

      w.posts.length = 0
      const reqsBeforeTicks = srv.state.pipeListRequests
      for (let tick = 1; tick <= 3; tick++) {
        t += 15_000
        await w.handlers['pipelines.watch']({ repo, visible: true, id: 'panel-a' })
        await w.handlers['pipelines.watch']({ repo, visible: true, id: 'panel-b' })
        await w.mod._test.tickWatch()
      }
      assert(srv.state.pipeListRequests === reqsBeforeTicks + 3, `expected 3 unchanged watch ticks, got ${srv.state.pipeListRequests - reqsBeforeTicks}`)
      assert(w.posts.filter((p) => p.name === 'pipelines.changed').length === 0, `expected 0 posts on unchanged ticks, got ${JSON.stringify(w.posts)}`)

      // One change on the service fetched by panel B: design predicts 1 post and 3 list requests (1 trigger + 2 panel reloads)
      srv.state.pipelines[0].status = 'success'
      srv.state.pipelines[0].updated_at = '2026-12-10T10:02:00Z'
      w.posts.length = 0
      const reqsBeforeChange = srv.state.pipeListRequests
      t += 5_000
      stateB = (await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })).items[0]?.state

      let handled = 0
      const changedPosts = () => w.posts.filter((p) => p.name === 'pipelines.changed' && p.data?.repo === repo)
      while (handled < changedPosts().length && handled < 10) {
        handled++
        stateA = (await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })).items[0]?.state
        stateB = (await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })).items[0]?.state
      }
      const totalPosts = changedPosts().length
      const totalReqs = srv.state.pipeListRequests - reqsBeforeChange
      assert(totalPosts === 1, `expected exactly 1 pipelines.changed post after one change, got ${totalPosts}`)
      assert(totalReqs === 3, `expected exactly 3 list requests after one change (1 trigger + 2 panel reloads), got ${totalReqs}`)
      assert(stateA === 'passed' && stateB === 'passed', `expected both panels passed, got ${stateA}/${stateB}`)

      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'panel-a' })
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'panel-b' })
      await w.mod._test.tickWatch()
      assert(changedPosts().length === 1, `expected no further posts after settling, got ${changedPosts().length}`)
      assert(srv.state.pipeListRequests - reqsBeforeChange === 3, `expected no further list requests after finish, got ${srv.state.pipeListRequests - reqsBeforeChange}`)
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // S1 cache.stored is true when held in worker cache (watch.at matches) and false for cache off, no identity, and uncached light fetch
  await check('S1 pipelines cache.stored is true when cached and false when cache off or no identity', async () => {
    const srv = await startGitLabServer()
    const repo = makeRepo('gl-s1', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: 'tok-s1-1' }])
    const cacheDir = newCacheDir('s1-cached')
    const wCached = await startWorker({ cacheDir, workspaces: [{ path: repo, name: 'app' }] })
    try {
      const r1 = await wCached.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.cache?.stored === true, `expected stored === true on cold cached load, got ${JSON.stringify(r1.cache)}`)
      const wa1 = await wCached.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-s1' })
      assert(wa1.at === r1.cache.at, `expected watch.at (${wa1.at}) to equal answer cache.at (${r1.cache.at})`)

      const r2 = await wCached.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r2.cache?.fromCache === true && r2.cache?.stored === true, `expected stored === true on cache hit, got ${JSON.stringify(r2.cache)}`)

      await wCached.commands.clearCache()
      const rLight = await wCached.handlers.git({ op: 'pipelines', repo, args: { all: true, light: true, fresh: true } })
      assert(rLight.cache?.stored === false, `expected stored === false on uncached light fetch, got ${JSON.stringify(rLight.cache)}`)
    } finally {
      await wCached.stop()
    }

    const wOff = await startWorker({ cacheOff: true, workspaces: [{ path: repo, name: 'app' }] })
    try {
      const rOff = await wOff.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(rOff.cache?.stored === false, `expected stored === false with cache off, got ${JSON.stringify(rOff.cache)}`)
      const waOff = await wOff.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-s1-off' })
      assert(waOff.at === null, `expected watch.at === null with cache off, got ${JSON.stringify(waOff)}`)
    } finally {
      await wOff.stop()
      await srv.close()
    }

    const fakeGhS1 = path.join(W, 'fake-gh-s1.mjs')
    fs.writeFileSync(
      fakeGhS1,
      `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('gh version 2.60.0'); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in to github.com as ana'); process.exit(0) }
if (args[0] === 'api') {
  process.stdout.write(JSON.stringify({ workflow_runs: [{ id: 801, name: 'CI', display_title: 'Run', status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: 'aaaa1111', event: 'push', actor: { login: 'ana' }, run_started_at: '2026-12-10T10:00:00Z', created_at: '2026-12-10T10:00:00Z', updated_at: '2026-12-10T10:01:00Z', html_url: 'https://github.com/team/app/actions/runs/801' }] }))
  process.exit(0)
}
process.exit(1)
`,
      { mode: 0o755 }
    )
    const ghRepo = makeRepo('gh-s1-noid', 'https://github.com/team/app.git', 'github')
    writeCreds()
    const wNoId = await startWorker({
      cacheDir: newCacheDir('s1-noid'),
      workspaces: [{ path: ghRepo, name: 'app' }],
      env: { GIT_CONTROL_GH_BIN: fakeGhS1, GH_TOKEN: 'tok-s1-noid' }
    })
    try {
      const rNoId = await wNoId.handlers.git({ op: 'pipelines', repo: ghRepo, args: { all: true } })
      assert(rNoId.cache?.stored === false, `expected stored === false with no cache identity, got ${JSON.stringify(rNoId.cache)}`)
      const waNoId = await wNoId.handlers['pipelines.watch']({ repo: ghRepo, visible: true, id: 'tab-s1-noid' })
      assert(waNoId.at === null, `expected watch.at === null with no cache identity, got ${JSON.stringify(waNoId)}`)
    } finally {
      await wNoId.stop()
    }
  })

  // F2 watch seeded from a cached list has no signature; when CLI later loses identity, the first uncached tick announces the finish once
  await check('F2 watch seeded from cached list posts once when first uncached tick finishes', async () => {
    let dropIdentity = false
    let pipeStatus = 'in_progress'
    let pipeConclusion = null
    const ctrl = http.createServer(async (req, res) => {
      req.resume()
      await new Promise((r) => req.on('end', r))
      const u = new URL(req.url, 'http://127.0.0.1')
      if (u.pathname === '/config-user') {
        if (dropIdentity) {
          res.writeHead(404)
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('ana\n')
        return
      }
      if (u.pathname === '/runs') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            workflow_runs: [
              {
                id: 805,
                name: 'CI',
                display_title: 'Seeded then uncached',
                status: pipeStatus,
                conclusion: pipeConclusion,
                head_branch: 'main',
                head_sha: 'cafebabe1234',
                event: 'push',
                actor: { login: 'ana' },
                run_started_at: '2026-12-10T10:00:00Z',
                created_at: '2026-12-10T10:00:00Z',
                updated_at: '2026-12-10T10:01:00Z',
                html_url: 'https://github.com/team/app/actions/runs/805'
              }
            ]
          })
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => ctrl.listen(0, '127.0.0.1', r))
    const ctrlOrigin = `http://127.0.0.1:${ctrl.address().port}`
    const fakeGh = path.join(W, 'fake-gh-f2.mjs')
    fs.writeFileSync(
      fakeGh,
      `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('gh version 2.60.0'); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in to github.com as ana'); process.exit(0) }
if (args[0] === 'config' && args[1] === 'get' && args[2] === 'user') {
  const r = await fetch(${JSON.stringify(ctrlOrigin + '/config-user')})
  if (!r.ok) process.exit(1)
  process.stdout.write(await r.text())
  process.exit(0)
}
if (args[0] === 'api') {
  const r = await fetch(${JSON.stringify(ctrlOrigin + '/runs')})
  process.stdout.write(await r.text())
  process.exit(0)
}
process.exit(1)
`,
      { mode: 0o755 }
    )
    const repo = makeRepo('gh-f2-seed', 'https://github.com/team/app.git', 'github')
    writeCreds()
    const cacheDir = newCacheDir('f2-seed')
    let t = 1_700_000_000_000
    let w = null
    try {
      w = await startWorker({
        cacheDir,
        clock: () => t,
        workspaces: [{ path: repo, name: 'app' }],
        env: { GIT_CONTROL_GH_BIN: fakeGh }
      })
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0]?.state === 'running' && r1.cache?.stored === true, `expected cached running row, got ${JSON.stringify(r1)}`)
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-f2' })

      dropIdentity = true
      pipeStatus = 'completed'
      pipeConclusion = 'success'
      w.posts.length = 0
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-f2' })
      await w.mod._test.tickWatch()

      const posts = w.posts.filter((p) => p.name === 'pipelines.changed' && p.data?.repo === repo)
      assert(posts.length === 1, `expected 1 pipelines.changed post on first uncached tick after cached watch seed, got ${JSON.stringify(w.posts)}`)

      w.posts.length = 0
      const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r2.items[0]?.state === 'passed' && r2.cache?.stored === false, `expected uncached passed row, got ${JSON.stringify(r2)}`)
      assert(w.posts.filter((p) => p.name === 'pipelines.changed').length === 0, `panel reload after post must not post again: ${JSON.stringify(w.posts)}`)
    } finally {
      try {
        if (w) await w.stop()
      } finally {
        ctrl.closeAllConnections?.()
        await new Promise((r) => ctrl.close(r))
      }
    }
  })

  // 6.4(a) nothing sensitive on disk & 6.4(b) only the fingerprint derives from the login
  await check('6.4a nothing sensitive on disk and 6.4b only the fingerprint derives from the login', async () => {
    const TOKEN = 'tok-SECRET-1234'
    const DIFF_MARKER = 'DIFF-MARKER-77'
    const LOG_MARKER = 'LOG-MARKER-88'
    const srv = await startGitLabServer({
      diffText: `@@ -1 +1 @@\n-before\n+${DIFF_MARKER}\n`,
      jobLog: `step output\n${LOG_MARKER}\ndone\n`
    })
    const repo = makeRepo('gl-sec', `${srv.origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin: srv.origin, user: 'me', token: TOKEN }])
    const storage = new Map()
    const cacheDir = newCacheDir('sec-ab')
    const w = await startWorker({ storage, cacheDir, workspaces: [{ path: repo, name: 'app' }] })
    try {
      const inbox = await w.handlers['reviews.list']({ repo })
      assert(inbox.items.length === 1, 'expected 1 inbox item')
      const item = inbox.items[0]
      const detail = await w.handlers['reviews.detail']({ ...item, ci: undefined })
      assert(detail && detail.title, 'expected detail answer')
      const diff = await w.handlers['reviews.diff']({ ...item, ci: undefined })
      assert(String(diff?.diff || '').includes(DIFF_MARKER), 'diff response did not contain marker')
      const pipes = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(pipes.items.length === 1, 'expected 1 pipeline')
      const log = await w.handlers.git({ op: 'jobLog', repo, args: { id: 501 } })
      assert(String(log?.log ?? log ?? '').includes(LOG_MARKER), 'job log response did not contain marker')

      const sha256Hex = createHash('sha256').update(TOKEN).digest('hex')
      const sha1Hex = createHash('sha1').update(TOKEN).digest('hex')
      const forbidden = [TOKEN, DIFF_MARKER, LOG_MARKER, sha256Hex, sha1Hex]

      const files = fs.readdirSync(cacheDir)
      assert(files.some((f) => f.includes('cache-v1.sqlite')), 'cache file missing')
      for (const f of files) {
        const raw = fs.readFileSync(path.join(cacheDir, f))
        const txt = raw.toString('latin1')
        const txtUtf8 = raw.toString('utf8')
        for (const m of forbidden) {
          assert(!txt.includes(m) && !txtUtf8.includes(m), `cache file ${f} contained forbidden marker ${m}`)
        }
      }
      for (const [k, v] of storage) {
        const s = JSON.stringify(v)
        for (const m of forbidden) {
          assert(!s.includes(m), `storage key ${k} contained forbidden marker ${m}`)
        }
      }

      const db = new DatabaseSync(path.join(cacheDir, 'cache-v1.sqlite'))
      try {
        const rows = db.prepare('SELECT key FROM entries').all()
        assert(rows.length > 0, 'expected cached entries in cache-v1.sqlite')
        for (const row of rows) {
          const parsed = JSON.parse(row.key)
          assert(Array.isArray(parsed) && typeof parsed[2] === 'string' && /^[0-9a-f]{64}$/.test(parsed[2]), `cache key identity is not 64-char hex: ${row.key}`)
        }
      } finally {
        db.close()
      }
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // S1: ETag store drops unused fields (check-run output.text, pull/review/run bodies) and still rebuilds identical items on 304
  await check('S1 ETag store drops check-run output and pull description while 304 rebuilds identical item', async () => {
    const CHECK_LOG_MARKER = 'CHECK-OUTPUT-LOG-MARKER-91'
    const PULL_BODY_MARKER = 'PULL-DESCRIPTION-MARKER-92'
    const REVIEW_BODY_MARKER = 'REVIEW-BODY-MARKER-93'
    const RUN_BODY_MARKER = 'RUN-COMMIT-BODY-MARKER-94'
    let updatedAt = '2026-12-10T10:00:00Z'
    let pullTag = 'W/"pull-s1"'
    let checkTag = 'W/"chk-s1"'
    const got304 = new Set()
    const srv = http.createServer((rq, rs) => {
      const u = new URL(rq.url, 'http://127.0.0.1')
      const p = u.pathname
      const inm = rq.headers['if-none-match']
      const send = (code, body, extra = {}) => {
        rs.writeHead(code, { 'Content-Type': 'application/json', ...extra })
        rs.end(JSON.stringify(body))
      }
      if (p === '/user') return send(200, { login: 'me' })
      if (p === '/search/issues') {
        const isReview = (u.searchParams.get('q') || '').includes('review-requested:')
        const items = isReview
          ? [
              {
                number: 1,
                html_url: 'https://github.com/o/r/pull/1',
                title: 'PR with sensitive output',
                repository_url: 'https://api.github.com/repos/o/r',
                user: { login: 'dev' },
                state: 'open',
                updated_at: updatedAt,
                draft: false,
                labels: [],
                comments: 0,
                assignees: []
              }
            ]
          : []
        return send(200, { total_count: items.length, incomplete_results: false, items })
      }
      if (p === '/repos/o/r/pulls/1') {
        if (inm === pullTag) {
          got304.add('pull')
          rs.writeHead(304, { ETag: pullTag })
          return rs.end()
        }
        return send(
          200,
          { number: 1, head: { sha: 'sha1' }, state: 'open', body: `PR description ${PULL_BODY_MARKER}` },
          { ETag: pullTag }
        )
      }
      if (p === '/repos/o/r/pulls/1/reviews') {
        if (inm === 'W/"rev-s1"') {
          got304.add('reviews')
          rs.writeHead(304, { ETag: 'W/"rev-s1"' })
          return rs.end()
        }
        return send(
          200,
          [{ user: { login: 'alice' }, state: 'APPROVED', body: `LGTM ${REVIEW_BODY_MARKER}` }],
          { ETag: 'W/"rev-s1"' }
        )
      }
      if (p === '/repos/o/r/commits/sha1/check-runs') {
        if (inm === checkTag) {
          got304.add('check-runs')
          rs.writeHead(304, { ETag: checkTag })
          return rs.end()
        }
        return send(
          200,
          {
            check_runs: [
              {
                id: 1,
                name: 'ci',
                status: 'completed',
                conclusion: 'success',
                completed_at: '2026-12-10T10:05:00Z',
                output: { title: 'CI', summary: 'details', text: `job output ${CHECK_LOG_MARKER}` }
              }
            ]
          },
          { ETag: checkTag }
        )
      }
      if (p === '/repos/o/r/commits/sha1/status') return send(200, { statuses: [] })
      if (p === '/repos/o/r') return send(200, { permissions: { push: true } })
      if (p === '/repos/o/r/actions/runs') {
        if (inm === 'W/"runs-s1"') {
          got304.add('runs')
          rs.writeHead(304, { ETag: 'W/"runs-s1"' })
          return rs.end()
        }
        return send(
          200,
          {
            workflow_runs: [
              {
                id: 101,
                name: 'CI',
                display_title: 'Run 1',
                status: 'completed',
                conclusion: 'success',
                head_branch: 'main',
                head_sha: 'sha1',
                event: 'push',
                actor: { login: 'me' },
                run_started_at: '2026-12-10T10:00:00Z',
                created_at: '2026-12-10T10:00:00Z',
                updated_at: '2026-12-10T10:01:00Z',
                html_url: 'https://github.com/o/r/actions/runs/101',
                head_commit: { message: `subject\n${RUN_BODY_MARKER}` },
                logs_url: `https://example.test/${RUN_BODY_MARKER}`
              }
            ]
          },
          { ETag: 'W/"runs-s1"' }
        )
      }
      send(200, [])
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const apiBase = `http://127.0.0.1:${srv.address().port}`
    const repo = makeRepo('gh-s1-etag', 'https://github.com/o/r.git', 'github')
    writeCreds([{ origin: 'https://github.com', user: 'me', token: 'tok-s1-etag' }])
    const storage = new Map()
    const cacheDir = newCacheDir('s1-etag')
    let t = 1_700_000_000_000
    let w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      workspaces: [{ path: repo, name: 'r' }],
      env: { GITX_API_KIND: 'github', GITX_API_BASE: apiBase }
    })
    let w2 = null
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 1, `expected 1 GitHub inbox item, got ${r1.items.length}`)
      const it1 = r1.items[0]
      assert(
        it1.ci === 'passed' && it1.ciFinishedAt === Date.parse('2026-12-10T10:05:00Z') && it1.approvedCount === 1 && it1.canMerge === true,
        `unexpected initial item: ${JSON.stringify(it1)}`
      )

      const p1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(p1.items.length === 1 && p1.items[0].state === 'passed', `unexpected initial pipeline: ${JSON.stringify(p1.items)}`)

      const assertNoMarkersOnDisk = (markers) => {
        const files = fs.readdirSync(cacheDir)
        assert(files.some((f) => f.includes('cache-v1.sqlite')), 'cache file missing')
        for (const f of files) {
          const raw = fs.readFileSync(path.join(cacheDir, f))
          const txt = raw.toString('latin1')
          const txtUtf8 = raw.toString('utf8')
          for (const m of markers) {
            assert(!txt.includes(m) && !txtUtf8.includes(m), `cache file ${f} contained forbidden marker ${m}`)
          }
        }
      }
      const forbidden = [CHECK_LOG_MARKER, PULL_BODY_MARKER, REVIEW_BODY_MARKER, RUN_BODY_MARKER]
      assertNoMarkersOnDisk(forbidden)
      for (const [k, v] of storage) {
        const s = JSON.stringify(v)
        for (const m of forbidden) {
          assert(!s.includes(m), `storage key ${k} contained forbidden marker ${m}`)
        }
      }

      // Advance past CI recheck window and bump search updated_at so pull, reviews, check-runs, and runs all re-query and receive 304
      t += 16 * 60_000
      updatedAt = '2026-12-10T10:20:00Z'
      const r2 = await w.handlers['reviews.list']({ repo, fresh: true })
      const it2 = r2.items[0]
      assert(got304.has('pull') && got304.has('reviews') && got304.has('check-runs'), `expected 304 for pull/reviews/check-runs, got ${JSON.stringify([...got304])}`)
      assert(
        it2.ci === it1.ci &&
          it2.ciFinishedAt === it1.ciFinishedAt &&
          it2.approvedCount === it1.approvedCount &&
          it2.myApproved === it1.myApproved &&
          it2.canMerge === it1.canMerge,
        `304 item differed: before=${JSON.stringify(it1)} after=${JSON.stringify(it2)}`
      )

      const p2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(got304.has('runs'), `expected 304 for workflow runs, got ${JSON.stringify([...got304])}`)
      assert(JSON.stringify(p2.items) === JSON.stringify(p1.items), `304 pipelines differed: before=${JSON.stringify(p1.items)} after=${JSON.stringify(p2.items)}`)

      // Legacy full-body entries stored by an earlier build stay readable on 304 and are rewritten trimmed so markers disappear from disk
      const LEGACY_PULL_MARKER = 'LEGACY-PULL-BODY-MARKER-95'
      const LEGACY_CHECK_MARKER = 'LEGACY-CHECK-OUTPUT-MARKER-96'
      const where = { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: 'o/r' }
      const ctx = await w.mod._test.ctxFor(where, null, 'git')
      pullTag = 'W/"pull-legacy"'
      checkTag = 'W/"chk-legacy"'
      const pullEk = JSON.stringify([ctx.exec, ctx.host, ctx.who, 'etag', 'github:pull:o/r#1'])
      const checkEk = JSON.stringify([ctx.exec, ctx.host, ctx.who, 'etag', 'github:check-runs:o/r@sha1'])
      w.mod._test.cache.set(pullEk, { etag: pullTag, body: { number: 1, head: { sha: 'sha1' }, body: `old ${LEGACY_PULL_MARKER}`, extra: true } }, { at: t })
      w.mod._test.cache.set(
        checkEk,
        {
          etag: checkTag,
          body: {
            check_runs: [
              {
                id: 1,
                status: 'completed',
                conclusion: 'success',
                completed_at: '2026-12-10T10:05:00Z',
                output: { title: 'CI', summary: 'old', text: `old ${LEGACY_CHECK_MARKER}` }
              }
            ]
          }
        },
        { at: t }
      )
      await w.stop()
      w = null
      const beforeLegacyBytes = fs.readFileSync(path.join(cacheDir, 'cache-v1.sqlite')).toString('latin1')
      assert(
        beforeLegacyBytes.includes(LEGACY_PULL_MARKER) && beforeLegacyBytes.includes(LEGACY_CHECK_MARKER),
        'expected legacy markers to be on disk before 304'
      )

      w2 = await startWorker({
        storage,
        cacheDir,
        clock: () => t,
        workspaces: [{ path: repo, name: 'r' }],
        env: { GITX_API_KIND: 'github', GITX_API_BASE: apiBase }
      })
      got304.clear()
      t += 16 * 60_000
      updatedAt = '2026-12-10T10:40:00Z'
      const r3 = await w2.handlers['reviews.list']({ repo, fresh: true })
      assert(got304.has('pull') && got304.has('check-runs'), `expected 304 against legacy stored entries, got ${JSON.stringify([...got304])}`)
      assert(
        r3.items[0].ci === it1.ci && r3.items[0].ciFinishedAt === it1.ciFinishedAt,
        `legacy 304 failed to preserve CI state: ${JSON.stringify(r3.items[0])}`
      )
      await w2.stop()
      w2 = null
      assertNoMarkersOnDisk([LEGACY_PULL_MARKER, LEGACY_CHECK_MARKER])
    } finally {
      if (w) await w.stop()
      if (w2) await w2.stop()
      srv.closeAllConnections?.()
      await new Promise((r) => srv.close(r))
    }
  })

  // G2: forgeApi has no validate bypass; ETag bodies are always trimmed and unknown kinds are not stored
  await check('G2 forgeApi does not skip trimming when validate is passed', async () => {
    const VALIDATE_MARKER = 'VALIDATE-BYPASS-MARKER-97'
    const srv = http.createServer((rq, rs) => {
      rs.writeHead(200, { 'Content-Type': 'application/json', ETag: 'W/"g2-1"' })
      rs.end(JSON.stringify({ number: 1, head: { sha: 'sha1' }, body: `secret ${VALIDATE_MARKER}` }))
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const apiBase = `http://127.0.0.1:${srv.address().port}`
    writeCreds([{ origin: 'https://github.com', user: 'me', token: 'tok-g2' }])
    const cacheDir = newCacheDir('g2-validate')
    const w = await startWorker({
      cacheDir,
      env: { GITX_API_KIND: 'github', GITX_API_BASE: apiBase }
    })
    try {
      const where = { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: 'o/r' }
      const ctx = await w.mod._test.ctxFor(where, null, 'git')
      await w.mod._test.forgeApi(where, 'GET', '/repos/o/r/pulls/1', {
        ctx,
        etagKey: 'github:pull:o/r#1',
        validate: () => true
      })
      const pullEk = JSON.stringify([ctx.exec, ctx.host, ctx.who, 'etag', 'github:pull:o/r#1'])
      const stored = w.mod._test.cache.get(pullEk)?.value
      assert(stored && !JSON.stringify(stored).includes(VALIDATE_MARKER), `stored pull entry kept untrimmed body: ${JSON.stringify(stored)}`)

      await w.mod._test.forgeApi(where, 'GET', '/repos/o/r/pulls/1', {
        ctx,
        etagKey: 'github:unknown:o/r#1',
        validate: () => true
      })
      const unkEk = JSON.stringify([ctx.exec, ctx.host, ctx.who, 'etag', 'github:unknown:o/r#1'])
      assert(w.mod._test.cache.get(unkEk) === null, `unknown etagKey should not be stored: ${JSON.stringify(w.mod._test.cache.get(unkEk))}`)
    } finally {
      await w.stop()
      srv.closeAllConnections?.()
      await new Promise((r) => srv.close(r))
    }
  })

  // S2: remote host named "local" (ssh://local/...) never shares cache entries or watch state with the desktop
  await check('S2 ssh://local gets separate cache entries and watch state from desktop', async () => {
    const srv = await startGitLabServer({
      pipelines: [
        {
          id: 301,
          status: 'running',
          ref: 'main',
          sha: 'aaa11112222',
          web_url: '',
          created_at: '2026-12-10T10:00:00Z',
          updated_at: '2026-12-10T10:01:00Z',
          source: 'push',
          user: { username: 'me', name: 'Me' }
        }
      ]
    })
    const repo = makeRepo('gl-s2-local', `${srv.origin}/team/app.git`, 'gitlab')
    const remoteRepo = `ssh://local${repo}`
    const remoteHome = path.join(W, 's2-remote-local-home')
    fs.mkdirSync(remoteHome, { recursive: true })
    const credCfg = [
      '[user]',
      '\tname = T',
      '\temail = t@example.test',
      '[init]',
      '\tdefaultBranch = main',
      `[credential "${srv.origin}"]`,
      `\thelper = "!f() { echo username=me; echo password=tok-s2-shared; }; f"`
    ].join('\n') + '\n'
    fs.writeFileSync(gcfg, credCfg)
    fs.writeFileSync(path.join(remoteHome, '.gitconfig'), credCfg)
    const cacheDir = newCacheDir('s2-local-host')
    let t = 1_700_000_000_000
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      workspaces: [{ path: repo, name: 'app' }],
      env: {
        FAKE_SSH_HOMES: JSON.stringify({ local: remoteHome }),
        FAKE_ORCA_ENVS: JSON.stringify([])
      }
    })
    try {
      const target = { kind: 'gitlab', host: srv.host, hostname: '127.0.0.1', protocol: 'http', path: 'team/app' }
      const ctxDesk = await w.mod._test.ctxFor(target, null, 'git', repo)
      const ctxRem = await w.mod._test.onHost('local', () => w.mod._test.ctxFor(target, null, 'git', repo))
      assert(ctxDesk && ctxRem && ctxDesk.exec !== ctxRem.exec, `desktop and ssh://local must have distinct exec keys: desk=${ctxDesk?.exec} rem=${ctxRem?.exec}`)

      // 1. Separate cache entries for identical project + login + path
      const d1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(d1.cache?.fromCache === false && d1.items[0]?.id === 301, `desktop load failed: ${JSON.stringify(d1)}`)
      const reqsAfterDesk = srv.state.pipeListRequests

      const r1 = await w.handlers.git({ op: 'pipelines', repo: remoteRepo, args: { all: true } })
      assert(
        r1.cache?.fromCache === false && srv.state.pipeListRequests > reqsAfterDesk,
        `ssh://local reused desktop cache entry: fromCache=${r1.cache?.fromCache}, reqsBefore=${reqsAfterDesk}, reqsAfter=${srv.state.pipeListRequests}`
      )

      // 2. Separate watch state: register both, hide desktop only, then tick — remote watch must keep running and post only for remoteRepo
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'desk-panel' })
      await w.handlers['pipelines.watch']({ repo: remoteRepo, visible: true, id: 'remote-panel' })
      await w.handlers['pipelines.watch']({ repo, visible: false, id: 'desk-panel' })

      srv.state.pipelines[0].status = 'success'
      srv.state.pipelines[0].updated_at = '2026-12-10T10:02:00Z'
      w.posts.length = 0
      t += 15_000
      await w.handlers['pipelines.watch']({ repo: remoteRepo, visible: true, id: 'remote-panel' })
      await w.mod._test.tickWatch()

      const pipePosts = w.posts.filter((p) => p.name === 'pipelines.changed')
      assert(
        pipePosts.some((p) => p.data?.repo === remoteRepo) && !pipePosts.some((p) => p.data?.repo === repo),
        `expected pipelines.changed only for ssh://local repo, got ${JSON.stringify(pipePosts)}`
      )
      // Desktop cache entry still holds its earlier running state while remote updated to passed
      const dCached = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      const rCached = await w.handlers.git({ op: 'pipelines', repo: remoteRepo, args: { all: true } })
      assert(
        dCached.cache?.fromCache === true && dCached.items[0]?.state === 'running' && rCached.cache?.fromCache === true && rCached.items[0]?.state === 'passed',
        `expected desktop=running and ssh://local=passed, got desk=${dCached.items[0]?.state} rem=${rCached.items[0]?.state}`
      )
    } finally {
      await w.stop()
      await srv.close()
    }
  })

  // W3(a): cache off, 401 login, stand-in panel answering every reviews.changed post with a list read stays bounded over 10 rounds
  await check('W3(a) cache off 401 raises reviews.changed once per login without looping', async () => {
    let statusCode = 401
    let httpListReqs = 0
    const srv = http.createServer((rq, rs) => {
      httpListReqs++
      rs.writeHead(statusCode, { 'Content-Type': 'application/json' })
      if (statusCode === 401) return rs.end(JSON.stringify({ message: '401 Unauthorized' }))
      if (rq.url.endsWith('/user')) return rs.end(JSON.stringify({ username: 'me' }))
      rs.end(JSON.stringify([]))
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const origin = `http://127.0.0.1:${srv.address().port}`
    const repo = makeRepo('w3a-401', `${origin}/team/app.git`, 'gitlab')
    writeCreds([{ origin, user: 'me', token: 'TOK_W3A_1' }])

    const MAX_ROUNDS = 10
    const BOUND = 2 // 1 initial list read + at most 1 follow-up list read from the single reviews.changed post
    let postCount = 0
    let listReads = 0
    let pendingList = Promise.resolve()
    let waitNextPost = null
    let w = null
    const triggerPanelRead = () => {
      listReads++
      pendingList = pendingList.then(() => w.handlers['reviews.list']({ repo }).catch(() => {}))
    }
    w = await startWorker({
      cacheOff: true,
      onPost: (name) => {
        if (name !== 'reviews.changed') return
        postCount++
        if (waitNextPost) {
          const r = waitNextPost
          waitNextPost = null
          r()
        }
        if (postCount <= MAX_ROUNDS) triggerPanelRead()
      },
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `${origin}/api/v4` }
    })
    const awaitPost = (target, deadlineMs = 1500) =>
      new Promise((resolve) => {
        if (postCount >= target) return resolve(true)
        const timer = setTimeout(() => {
          if (waitNextPost === onHit) waitNextPost = null
          resolve(false)
        }, deadlineMs)
        const onHit = () => {
          if (postCount >= target) {
            clearTimeout(timer)
            resolve(true)
          } else {
            waitNextPost = onHit
          }
        }
        waitNextPost = onHit
      })
    try {
      // Initial list read gets 401 -> raises reviews.changed once -> stand-in panel answers with 1 list read
      listReads++
      await w.handlers['reviews.list']({ repo })
      assert(await awaitPost(1, 2000), 'expected first reviews.changed post on initial 401')
      await pendingList

      // Over 10 rounds, let any further reviews.changed posts trigger panel list reads (debounce is 100ms)
      for (let round = 2; round <= MAX_ROUNDS; round++) {
        const got = await awaitPost(round, 350)
        if (!got) break
        await pendingList
      }
      assert(
        listReads <= BOUND && postCount === 1,
        `expected at most ${BOUND} list reads and 1 post over ${MAX_ROUNDS} rounds, got listReads=${listReads}, postCount=${postCount}, httpReqs=${httpListReqs}`
      )

      // Same login succeeds -> clears block -> later 401 raises reviews.changed once again
      statusCode = 200
      await w.handlers['reviews.list']({ repo })
      statusCode = 401
      const postsBeforeRecover401 = postCount
      await w.handlers['reviews.list']({ repo })
      assert(await awaitPost(postsBeforeRecover401 + 1, 2000), 'expected reviews.changed once again after a request succeeded and later got 401')
      await pendingList
      assert(!(await awaitPost(postsBeforeRecover401 + 2, 300)), `expected no second post after re-block, got ${postCount}`)

      // Changing login to a different failing token raises reviews.changed once for the new login
      writeCreds([{ origin, user: 'me', token: 'TOK_W3A_2' }])
      const postsBeforeNewLogin = postCount
      await w.handlers['reviews.list']({ repo })
      assert(await awaitPost(postsBeforeNewLogin + 1, 2000), 'expected reviews.changed once for a changed failing login')
      await pendingList
      assert(!(await awaitPost(postsBeforeNewLogin + 2, 300)), `expected no second post for changed login, got ${postCount}`)
    } finally {
      await w.stop()
      srv.closeAllConnections?.()
      await new Promise((r) => srv.close(r))
    }
  })
} finally {
  try {
    fs.rmSync(W, { recursive: true, force: true })
  } catch {}
}

console.log(fails ? `cache-e2e: ${fails} failed` : 'cache-e2e: all passed')
process.exit(fails ? 1 : 0)
