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
  inboxInterval = 60_000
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

  const handlers = {}
  const commands = {}
  const posts = []
  const barUpdates = []
  const logs = []
  const orca = {
    panels: {
      handle: (n, f) => (handlers[n] = f),
      post: (name, data) => posts.push({ name, data })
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
    pipeListRequests: 0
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
    if (state.holdGate && p.endsWith('/merge_requests')) {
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
      return send(200, { ...x, user: { username: 'me', name: 'Me' }, duration: 15, finished_at: x.updated_at })
    }
    if (/\/pipelines\/\d+\/jobs$/.test(p)) {
      return send(200, [{ id: 501, name: 'test', stage: 'test', status: 'success', duration: 12, web_url: `http://${host}/team/app/-/jobs/501` }])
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
    close: () => new Promise((r) => server.close(r))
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

      const inFlight = w.handlers['reviews.list']({ repo, fresh: true })
      const pipeInFlight = w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      await Promise.all([hitP, pipeHitP])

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
} finally {
  try {
    fs.rmSync(W, { recursive: true, force: true })
  } catch {}
}

console.log(fails ? `cache-e2e: ${fails} failed` : 'cache-e2e: all passed')
process.exit(fails ? 1 : 0)
