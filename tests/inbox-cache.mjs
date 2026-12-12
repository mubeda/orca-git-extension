// Inbox cache and background refresh: node tests/inbox-cache.mjs
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const FAKE_CLI = path.join(ROOT, 'fake-forge-cli.mjs')
const FAKE_SSH = path.join(ROOT, 'fake-ssh.mjs')
const FAKE_ORCA = path.join(ROOT, 'fake-orca.mjs')
const W = fs.mkdtempSync(path.join(os.tmpdir(), 'gitx-inbox-cache-'))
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
delete process.env.GH_TOKEN
delete process.env.GITHUB_TOKEN
delete process.env.GH_ENTERPRISE_TOKEN
delete process.env.GITHUB_ENTERPRISE_TOKEN
delete process.env.GITLAB_TOKEN
delete process.env.GITLAB_ACCESS_TOKEN
delete process.env.OAUTH_TOKEN
delete process.env.GLAB_TOKEN
delete process.env.CI_JOB_TOKEN
delete process.env.GLAB_CONFIG_DIR

function writeCreds(entries = [], file = gcfg) {
  const lines = ['[user]', '\tname = T', '\temail = t@example.test', '[init]', '\tdefaultBranch = main']
  for (const { origin, user = 'u', token } of entries) {
    lines.push(`[credential "${origin}"]`)
    lines.push(`\thelper = "!f() { echo username=${user}; echo password=${token}; }; f"`)
  }
  fs.writeFileSync(file, lines.join('\n') + '\n')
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
function newCacheDir(label) {
  return path.join(W, `cache-${label}-${++dirSeq}`)
}

let importSeq = 0
async function startWorker({
  storage = new Map(),
  hasStorage = true,
  clock = () => Date.now(),
  workspaces = [],
  withStatusBar = false,
  withNotifications = false,
  cacheDir,
  cacheOff = false,
  inboxInterval = 200,
  onPost = null,
  env = {}
} = {}) {
  const prevEnv = {}
  const setEnv = (k, v) => {
    if (!(k in prevEnv)) prevEnv[k] = process.env[k]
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
  if (inboxInterval !== null && inboxInterval !== undefined) setEnv('GITX_INBOX_INTERVAL', inboxInterval)
  else setEnv('GITX_INBOX_INTERVAL', undefined)
  for (const [k, v] of Object.entries(env)) setEnv(k, v)

  const handlers = {}
  const commands = {}
  const posts = []
  const barUpdates = []
  const notifications = []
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
        if (n === 'storage.get' || n === 'storage.set') return hasStorage
        if (withStatusBar && (n === 'statusBar.update' || n === 'workspace.list')) return true
        if (withNotifications && (n === 'notifications.show' || n === 'settings.get')) return true
        if (n === 'workspace.list' && workspaces.length > 0) return true
        return false
      },
      call: async (n, a) => {
        if (n === 'storage.get') return { value: storage.has(a.key) ? structuredClone(storage.get(a.key)) : undefined }
        if (n === 'storage.set') {
          storage.set(a.key, structuredClone(a.value))
          return {}
        }
        if (n === 'workspace.list') return { workspaces }
        if (n === 'statusBar.update') {
          barUpdates.push(a)
          return {}
        }
        if (n === 'notifications.show') {
          notifications.push(a)
          return {}
        }
        if (n === 'settings.get') return { settings: { notifyPullRequests: withNotifications ? 'all' : 'off' } }
        return {}
      }
    },
    commands: { register: (n, f) => (commands[n] = f) },
    events: { on() {} },
    log: (m) => logs.push(m)
  }

  try {
    const url = pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href + `?run=${++importSeq}`
    const mod = await import(url)
    mod._test.setNow(clock)
    mod.default(orca)
    await mod._test.ready
    return {
      mod,
      handlers,
      commands,
      orca,
      posts,
      barUpdates,
      notifications,
      logs,
      restoreEnv: () => {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      }
    }
  } catch (e) {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    throw e
  }
}

function startServer(handler) {
  let requests = 0
  const log = []
  const server = http.createServer((rq, rs) => {
    requests++
    const u = new URL(rq.url, 'http://127.0.0.1')
    log.push({ method: rq.method, path: u.pathname, query: u.search, headers: rq.headers })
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
        log,
        resetCounts() {
          requests = 0
          log.length = 0
        },
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.()
            server.close(r)
          })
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

// ==================== Task 4.1: Cache start, login identity and sign-in errors ====================

// (a) same login
await check('4.1a same login', async () => {
  const srv = await startServer((rq, rs, u, send) => send(200, { username: 'me' }))
  const host = `127.0.0.1:${srv.port}`
  const h = { kind: 'gitlab', host, hostname: '127.0.0.1', protocol: 'http', path: '' }
  writeCreds([{ origin: `http://${host}`, token: 'SECRET_TOKEN_ALPHA_1' }])
  const cacheDir = newCacheDir('41a')
  const storage = new Map()
  const w1 = await startWorker({ storage, cacheDir })
  let id1, id2
  try {
    id1 = await w1.mod._test.whoFor(h, 'git')
    assert(typeof id1 === 'string' && /^[0-9a-f]{64}$/.test(id1), `expected 64 hex chars, got ${id1}`)
    assert(srv.requests === 0, `expected 0 requests, got ${srv.requests}`)
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }
  const w2 = await startWorker({ storage, cacheDir })
  try {
    id2 = await w2.mod._test.whoFor(h, 'git')
    assert(id2 === id1, `expected same identity after restart: ${id1} !== ${id2}`)
    assert(srv.requests === 0, `expected 0 requests after restart, got ${srv.requests}`)
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// (b) token replaced
await check('4.1b token replaced', async () => {
  const host = 'gitlab.example.test'
  const h = { kind: 'gitlab', host, hostname: host, protocol: 'https', path: '' }
  const cacheDir = newCacheDir('41b')
  const storage = new Map()
  writeCreds([{ origin: `https://${host}`, token: 'SECRET_TOKEN_ONE' }])
  const w1 = await startWorker({ storage, cacheDir })
  let id1, id2
  try {
    id1 = await w1.mod._test.whoFor(h, 'git')
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }
  writeCreds([{ origin: `https://${host}`, token: 'SECRET_TOKEN_TWO' }])
  const w2 = await startWorker({ storage, cacheDir })
  try {
    id2 = await w2.mod._test.whoFor(h, 'git')
    assert(id1 && id2 && id1 !== id2, `expected different identities: ${id1} vs ${id2}`)
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
  }
})

// (c) two machines
await check('4.1c two machines', async () => {
  const host = 'github.com'
  const h = { kind: 'github', host, hostname: host, protocol: 'https', path: '' }
  const cacheDir = newCacheDir('41c')
  const storage = new Map()
  const homeA = path.join(W, 'remote-home-a')
  const homeB = path.join(W, 'remote-home-b')
  fs.mkdirSync(homeA, { recursive: true })
  fs.mkdirSync(homeB, { recursive: true })
  writeCreds([{ origin: `https://${host}`, token: 'REMOTE_TOKEN_A' }], path.join(homeA, '.gitconfig'))
  writeCreds([{ origin: `https://${host}`, token: 'REMOTE_TOKEN_B' }], path.join(homeB, '.gitconfig'))
  writeCreds([{ origin: `https://${host}`, token: 'LOCAL_TOKEN_L' }])
  const w = await startWorker({
    storage,
    cacheDir,
    env: {
      FAKE_SSH_HOMES: JSON.stringify({ 'srv-a': homeA, 'srv-b': homeB }),
      FAKE_ORCA_ENVS: JSON.stringify([])
    }
  })
  try {
    const ctxA = await w.mod._test.onHost('srv-a', () => w.mod._test.ctxFor(h, null, 'git'))
    const ctxB = await w.mod._test.onHost('srv-b', () => w.mod._test.ctxFor(h, null, 'git'))
    const ctxL = await w.mod._test.ctxFor(h, null, 'git')
    assert(ctxA && ctxB && ctxL, 'all three contexts should resolve')
    assert(ctxA.exec === 'ssh:srv-a', `expected exec ssh:srv-a, got ${ctxA.exec}`)
    assert(ctxB.exec === 'ssh:srv-b', `expected exec ssh:srv-b, got ${ctxB.exec}`)
    assert(ctxL.exec === 'local', `expected exec local, got ${ctxL.exec}`)
    assert(ctxA.who !== ctxB.who && ctxA.who !== ctxL.who && ctxB.who !== ctxL.who, 'distinct tokens must produce distinct identities')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
  }
})

// (d) storage holds no token
await check('4.1d storage holds no token', async () => {
  const host = 'gitlab.example.test'
  const h = { kind: 'gitlab', host, hostname: host, protocol: 'https', path: '' }
  const cacheDir = newCacheDir('41d')
  const storage = new Map()
  const tok1 = 'UNIQUE_SECRET_TOK_11111'
  const tok2 = 'UNIQUE_SECRET_TOK_22222'
  const sha1 = createHash('sha256').update(tok1).digest('hex')
  const sha2 = createHash('sha256').update(tok2).digest('hex')

  writeCreds([{ origin: `https://${host}`, token: tok1 }])
  const w1 = await startWorker({ storage, cacheDir })
  try {
    const ctx1 = await w1.mod._test.ctxFor(h, null, 'git')
    w1.mod._test.cache.set(JSON.stringify([ctx1.exec, ctx1.host, ctx1.who, 'list', 'test']), { ok: 1 })
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  writeCreds([{ origin: `https://${host}`, token: tok2 }])
  const w2 = await startWorker({ storage, cacheDir })
  try {
    const ctx2 = await w2.mod._test.ctxFor(h, null, 'git')
    w2.mod._test.cache.set(JSON.stringify([ctx2.exec, ctx2.host, ctx2.who, 'list', 'test']), { ok: 2 })
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
  }

  const storageDump = JSON.stringify([...storage.entries()])
  for (const needle of [tok1, tok2, sha1, sha2]) {
    assert(!storageDump.includes(needle), `storage leaked forbidden value`)
  }
  for (const name of fs.readdirSync(cacheDir)) {
    const buf = fs.readFileSync(path.join(cacheDir, name))
    for (const needle of [tok1, tok2, sha1, sha2]) {
      assert(!buf.includes(needle), `cache file ${name} leaked forbidden value`)
    }
  }
})

// (e) no storage
await check('4.1e no storage', async () => {
  const host = 'gitlab.example.test'
  const h = { kind: 'gitlab', host, hostname: host, protocol: 'https', path: '' }
  const cacheDir = newCacheDir('41e')
  writeCreds([{ origin: `https://${host}`, token: 'NO_STORAGE_TOKEN' }])

  const w1 = await startWorker({ hasStorage: false, cacheDir })
  let id1a, id1b
  try {
    id1a = await w1.mod._test.whoFor(h, 'git')
    id1b = await w1.mod._test.whoFor(h, 'git')
    assert(id1a && id1a === id1b, `expected same identity within one session: ${id1a} vs ${id1b}`)
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  const w2 = await startWorker({ hasStorage: false, cacheDir })
  try {
    const id2 = await w2.mod._test.whoFor(h, 'git')
    assert(id2 && id2 !== id1a, `expected different identity after restart without storage: ${id1a} vs ${id2}`)
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
  }
})

// (f) command-line sign-in (gh and glab)
await check('4.1f command-line sign-in', async () => {
  // Part 1: gh with local user ana vs empty vs GH_TOKEN
  const cliLog = path.join(W, 'cli-41f.log')
  const hGh = { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: '' }
  const wGh1 = await startWorker({
    cacheDir: newCacheDir('41f-gh1'),
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_CLI_LOG: cliLog,
      FAKE_FORGE_CLI_USER: 'ana'
    }
  })
  try {
    const who = await wGh1.mod._test.whoFor(hGh, 'cli')
    assert(who === 'cli:ana', `expected cli:ana, got ${who}`)
    const calls = fs.readFileSync(cliLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter(Array.isArray)
    assert(calls.length > 0 && calls.every((a) => a[0] === 'config'), `expected only local config calls, got ${JSON.stringify(calls)}`)
  } finally {
    await wGh1.mod._test.stop()
    wGh1.restoreEnv()
  }

  const wGhEmpty = await startWorker({
    cacheDir: newCacheDir('41f-gh2'),
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_CLI_USER: ''
    }
  })
  try {
    const who = await wGhEmpty.mod._test.whoFor(hGh, 'cli')
    assert(who === null, `expected null when gh reports nothing, got ${who}`)
  } finally {
    await wGhEmpty.mod._test.stop()
    wGhEmpty.restoreEnv()
  }

  const wGhTok = await startWorker({
    cacheDir: newCacheDir('41f-gh3'),
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_CLI_USER: 'ana',
      GH_TOKEN: 'envtok'
    }
  })
  try {
    const who = await wGhTok.mod._test.whoFor(hGh, 'cli')
    assert(who === null, `expected null when GH_TOKEN is set, got ${who}`)
  } finally {
    await wGhTok.mod._test.stop()
    wGhTok.restoreEnv()
  }

  // Part 2: glab config.yml with user ana vs missing vs GITLAB_TOKEN
  const glabDir = path.join(W, 'glab-cfg-41f')
  fs.mkdirSync(glabDir, { recursive: true })
  fs.writeFileSync(path.join(glabDir, 'config.yml'), 'hosts:\n  gitlab.example.test:\n    user: ana\n    token: dummy\n')
  const hGl = { kind: 'gitlab', host: 'gitlab.example.test', hostname: 'gitlab.example.test', protocol: 'https', path: '' }
  const wGl = await startWorker({
    cacheDir: newCacheDir('41f-gl1'),
    env: { GLAB_CONFIG_DIR: glabDir }
  })
  try {
    const who = await wGl.mod._test.whoFor(hGl, 'cli')
    assert(who === 'cli:ana', `expected cli:ana for glab, got ${who}`)
    const other = await wGl.mod._test.whoFor({ ...hGl, host: 'other.example.test', hostname: 'other.example.test' }, 'cli')
    assert(other === null, `expected null for missing glab host, got ${other}`)
  } finally {
    await wGl.mod._test.stop()
    wGl.restoreEnv()
  }

  const wGlTok = await startWorker({
    cacheDir: newCacheDir('41f-gl2'),
    env: { GLAB_CONFIG_DIR: glabDir, GITLAB_TOKEN: 'envtok' }
  })
  try {
    const who = await wGlTok.mod._test.whoFor(hGl, 'cli')
    assert(who === null, `expected null when GITLAB_TOKEN is set, got ${who}`)
  } finally {
    await wGlTok.mod._test.stop()
    wGlTok.restoreEnv()
  }
})

// (g) blocked
await check('4.1g blocked', async () => {
  let mode = 'retry-ok' // 'retry-ok' | 'all-401' | 'ok' | 'hold-in-flight'
  let releaseInFlight = null
  let inFlightArrived = null
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname.endsWith('/slow')) {
      if (inFlightArrived) inFlightArrived()
      releaseInFlight = () => send(200, { ok: true })
      return
    }
    if (mode === 'retry-ok') {
      // Refuse Bearer (401), accept PRIVATE-TOKEN (200) -> successful retry must NOT block
      if (rq.headers['private-token']) return send(200, { username: 'me' })
      return send(401, { message: '401 Unauthorized' })
    }
    if (mode === 'all-401') return send(401, { message: '401 Unauthorized' })
    send(200, { username: 'me' })
  })
  const host = `127.0.0.1:${srv.port}`
  const h = { kind: 'gitlab', host, hostname: '127.0.0.1', protocol: 'http', path: '' }
  const hOther = { kind: 'gitlab', host: 'other.example.test', hostname: 'other.example.test', protocol: 'https', path: '' }
  writeCreds([{ origin: `http://${host}`, token: 'TOK_G_1' }])
  const cacheDir = newCacheDir('41g')
  const storage = new Map()
  let t = T0
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4` }
  })
  try {
    const ctx1 = await w.mod._test.ctxFor(h, null, 'git')
    const ctxOtherLogin = { ...ctx1, who: '0'.repeat(64) }
    const ctxOtherHost = { exec: ctx1.exec, host: hOther.host, who: ctx1.who }

    // 1. 401 followed by a successful retry blocks nothing
    mode = 'retry-ok'
    await w.mod._test.forgeApi(h, 'GET', '/user', { ctx: ctx1 })
    assert(!w.mod._test.hostBlocked(ctx1), '401 followed by successful retry must not block')

    // 2. Start an in-flight request before the block is set
    const arrivedP = new Promise((r) => (inFlightArrived = r))
    const inFlightP = w.mod._test.forgeApi(h, 'GET', '/slow', { ctx: ctx1 })
    await arrivedP

    // 3. Final 401 sets block for ctx1 only
    mode = 'all-401'
    let got401 = false
    try {
      await w.mod._test.forgeApi(h, 'GET', '/user', { ctx: ctx1 })
    } catch (e) {
      got401 = e.status === 401
    }
    assert(got401, 'expected 401 error')
    assert(w.mod._test.hostBlocked(ctx1) === true, 'ctx1 should be blocked after final 401')
    assert(w.mod._test.hostBlocked(ctxOtherLogin) === false, 'other login on same host must not be blocked')
    assert(w.mod._test.hostBlocked(ctxOtherHost) === false, 'other host must not be blocked')

    // 4. In-flight 200 finishing AFTER block was set must NOT clear it
    const rel = releaseInFlight
    releaseInFlight = null
    rel()
    await inFlightP
    assert(w.mod._test.hostBlocked(ctx1) === true, '200 from request already in flight must not clear block')

    // 5. A later 200 for ANOTHER login does not clear ctx1's block
    mode = 'ok'
    await w.mod._test.forgeApi(h, 'GET', '/user', { ctx: { ...ctxOtherLogin, cred: ctx1.cred } })
    assert(w.mod._test.hostBlocked(ctx1) === true, '200 for another login must not clear ctx1 block')

    // 6. A later 200 sent with the SAME login clears the block
    await w.mod._test.forgeApi(h, 'GET', '/user', { ctx: ctx1 })
    assert(w.mod._test.hostBlocked(ctx1) === false, 'later 200 for same login should clear block')
  } finally {
    if (releaseInFlight) releaseInFlight()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (h) GITX_CACHE=off
await check('4.1h GITX_CACHE=off', async () => {
  const fakeHome = path.join(W, 'home-41h')
  fs.mkdirSync(fakeHome, { recursive: true })
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (p === '/user') return send(200, { username: 'me' })
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-41h', `http://${host}/group/proj.git`, 'gitlab')
  writeCreds([{ origin: `http://${host}`, token: 'TOK_H' }])
  const w = await startWorker({
    cacheOff: true,
    env: {
      HOME: fakeHome,
      XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
      GITX_API_KIND: 'gitlab',
      GITX_API_BASE: `http://${host}/api/v4`
    }
  })
  try {
    assert(w.mod._test.cacheOff() === true, 'cacheOff() should be true')
    await w.handlers['reviews.list']({ repo })
    const found = []
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else found.push(p)
      }
    }
    walk(fakeHome)
    assert(found.length === 0, `expected no cache file under temporary home, found ${JSON.stringify(found)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (i) token changed while running
await check('4.1i token changed while running', async () => {
  let t = T0
  const host = 'gitlab.example.test'
  const h = { kind: 'gitlab', host, hostname: host, protocol: 'https', path: '' }
  const cacheDir = newCacheDir('41i')
  const storage = new Map()
  writeCreds([{ origin: `https://${host}`, token: 'RUNNING_TOK_1' }])
  const w = await startWorker({ storage, cacheDir, clock: () => t })
  try {
    const id1 = await w.mod._test.whoFor(h, 'git')
    // Change credential helper while worker is running
    writeCreds([{ origin: `https://${host}`, token: 'RUNNING_TOK_2' }])
    // Still inside 10-minute credCache memo
    t += 5 * 60_000
    const idStillMemo = await w.mod._test.whoFor(h, 'git')
    assert(idStillMemo === id1, 'expected memoized credential before 10 min')
    // Past 10 simulated minutes: credCache expires and whoFor gives the new value
    t += 6 * 60_000
    const id2 = await w.mod._test.whoFor(h, 'git')
    assert(id2 && id2 !== id1, `expected new identity after 10 simulated minutes: ${id1} vs ${id2}`)

    // Change again, then run the worker's own sign-in flow (reviews.setup) which clears credCache at once
    writeCreds([{ origin: `https://${host}`, token: 'RUNNING_TOK_3' }])
    await w.handlers['reviews.setup']({ host, step: 'glab-login' })
    const id3 = await w.mod._test.whoFor(h, 'git')
    assert(id3 && id3 !== id2, `expected new identity at once after setup flow: ${id2} vs ${id3}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
  }
})

// (j) revoked, then restart
await check('4.1j revoked, then restart', async () => {
  const srv = await startServer((rq, rs, u, send) => send(401, { message: '401 Unauthorized' }))
  const host = `127.0.0.1:${srv.port}`
  const h = { kind: 'gitlab', host, hostname: '127.0.0.1', protocol: 'http', path: '' }
  writeCreds([{ origin: `http://${host}`, token: 'REVOKED_TOK' }])
  const cacheDir = newCacheDir('41j')
  const storage = new Map()
  let entryKey
  const w1 = await startWorker({
    storage,
    cacheDir,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4` }
  })
  try {
    const ctx = await w1.mod._test.ctxFor(h, null, 'git')
    entryKey = JSON.stringify([ctx.exec, ctx.host, ctx.who, 'list', 'open'])
    w1.mod._test.cache.set(entryKey, [{ id: 1 }])
    assert(w1.mod._test.cache.get(entryKey) !== null, 'entry should exist before 401')
    try {
      await w1.mod._test.forgeApi(h, 'GET', '/user', { ctx })
    } catch {}
    assert(w1.mod._test.cache.get(entryKey) === null, 'entry should be deleted immediately on 401')
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Restart with the same token: cached entry must still be gone
  const w2 = await startWorker({
    storage,
    cacheDir,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4` }
  })
  try {
    assert(w2.mod._test.cache.get(entryKey) === null, 'cached entry must remain gone after restart')
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// (k) route hint
await check('4.1k route hint', async () => {
  let holdAuth = false
  const heldAuth = []
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname === '/__hold-auth') {
      if (holdAuth) {
        heldAuth.push(() => send(200, 'ok'))
        return
      }
      return send(200, 'ok')
    }
    send(200, {})
  })
  const h = { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: '' }
  const cacheDir = newCacheDir('41k')
  const storage = new Map()
  writeCreds()

  // First start: learns CLI route and stores it under storage key 'via'
  const w1 = await startWorker({
    storage,
    cacheDir,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_CLI_USER: 'ana',
      FAKE_FORGE_CLI_HOLD_AUTH: `http://127.0.0.1:${srv.port}/__hold-auth`
    }
  })
  try {
    const ctx1 = await w1.mod._test.ctxFor(h, null, undefined)
    assert(ctx1 && ctx1.who === 'cli:ana', `expected cli:ana in first run, got ${JSON.stringify(ctx1)}`)
    assert(storage.has('via'), 'storage should have via hint')
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Restart with tool's sign-in check held: ctxFor answers immediately from stored route
  holdAuth = true
  const w2 = await startWorker({
    storage,
    cacheDir,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_CLI_USER: 'ana',
      FAKE_FORGE_CLI_HOLD_AUTH: `http://127.0.0.1:${srv.port}/__hold-auth`
    }
  })
  try {
    const tStart = Date.now()
    const ctx2 = await Promise.race([
      w2.mod._test.ctxFor(h, null, undefined),
      new Promise((_, rej) => setTimeout(() => rej(new Error('ctxFor blocked on held auth check')), 1000))
    ])
    assert(Date.now() - tStart < 500, 'ctxFor should answer at once from route hint')
    assert(ctx2 && ctx2.who === 'cli:ana', `expected cli:ana from route hint, got ${JSON.stringify(ctx2)}`)
  } finally {
    holdAuth = false
    while (heldAuth.length) heldAuth.shift()()
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// ==================== Shared fake forge server for Task 4.2 / 4.3 / M1 / M2 ====================

function createForgeServer(kind, opts = {}) {
  const state = {
    items: opts.items ?? 12,
    user: opts.user ?? 'me',
    hold: false,
    held: [],
    status: 200,
    badShape: false,
    noAccount: false,
    denyProjectPath: null,
    limitList: false,
    limitUser: false,
    paged: false,
    page2Mode: 'ok', // 'ok' | '500' | 'badShape' | '429'
    extraItems: [],
    approvedIds: new Set(),
    byAuth: null, // Map<authHeader, { user, items }>
    onAuthHold: false,
    delayMs: 0,
    customItems: null,
    ciById: null, // Map<id, status>
    ciFinishedById: null, // Map<id, isoString>
    ciBySha: null, // Map<sha, { status, conclusion, completed_at? }>
    onRequest: null,
    sendEtags: false
  }
  const serverLog = []
  let requests = 0

  const makeItems = (count, prefix, authorName, host) =>
    Array.from({ length: count }, (_, idx) => {
      const n = idx + 1
      return {
        n,
        title: `${prefix} ${n}`,
        author: n <= 3 ? authorName : 'ann',
        updated: '2026-12-01T10:00:00Z',
        host
      }
    })

  let port = 0
  const handle = (rq, rs, u) => {
    const p = u.pathname
    if (p === '/__hold-auth') {
      rs.writeHead(200, { 'Content-Type': 'text/plain' })
      rs.end('ok')
      return
    }
    requests++
    serverLog.push({ method: rq.method, path: p, query: u.search, auth: rq.headers.authorization || rq.headers['private-token'] || '', headers: { ...rq.headers } })
    if (state.onRequest) state.onRequest(rq, u)
    const send = (code, body, headers = {}) => {
      const isStr = typeof body === 'string'
      rs.writeHead(code, { 'Content-Type': isStr ? 'text/plain' : 'application/json', ...headers })
      rs.end(isStr ? body : JSON.stringify(body))
    }

    if (state.status === 401) return send(401, { message: '401 Unauthorized' })
    const host = opts.host || (kind === 'github' ? 'github.com' : kind === 'bitbucket' ? 'bitbucket.org' : `127.0.0.1:${port}`)

    const authHeader = rq.headers.authorization || ''
    const authProfile = state.byAuth?.get(authHeader)
    const curUser = authProfile ? authProfile.user : state.user
    const curItems = authProfile ? authProfile.items : state.customItems ? state.customItems.concat(state.extraItems) : makeItems(state.items, opts.prefix || 'Item', curUser, host).concat(state.extraItems)

    if (kind === 'gitlab') {
      const gp = p.replace(/^\/api\/v4/, '')
      if (gp === '/user') {
        if (state.limitUser) return send(429, 'Retry later', { 'retry-after': '45' })
        return send(200, { username: curUser })
      }
      if (/\/merge_requests$/.test(gp)) {
        if (state.limitList) return send(429, 'Retry later', { 'retry-after': '45' })
        if (state.denyProjectPath && gp.includes(encodeURIComponent(state.denyProjectPath))) {
          return send(403, { message: '403 Forbidden' })
        }
        if (state.badShape) return send(200, { message: 'maintenance' })
        if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
        let list = curItems
        const projMatch = gp.match(/^\/projects\/([^/]+)\/merge_requests$/)
        if (projMatch) {
          const proj = decodeURIComponent(projMatch[1])
          if (opts.projectItems && opts.projectItems[proj]) {
            list = opts.projectItems[proj]
          }
        }
        const mapped = list.map((x) => ({
          iid: x.n,
          project_id: x.projectId || 5,
          title: x.title,
          author: { username: x.author },
          state: 'opened',
          web_url: `http://${host}/${x.repo || 'group/proj'}/-/merge_requests/${x.n}`,
          references: { full: `${x.repo || 'group/proj'}!${x.n}` },
          source_branch: `b${x.n}`,
          target_branch: 'main',
          sha: x.sha || `sha${x.n}`,
          created_at: x.updated,
          updated_at: x.updated,
          reviewers: x.reviewer ? [{ username: x.reviewer }] : x.n <= 4 ? [{ username: curUser }] : [],
          assignees: [],
          head_pipeline: { status: state.ciById?.get(x.n) || 'success' }
        }))
        return send(200, mapped, { 'x-total': String(mapped.length) })
      }
      if (rq.method === 'POST' && /\/merge_requests\/(\d+)\/approve$/.test(gp)) {
        const iid = +gp.match(/\/merge_requests\/(\d+)\/approve$/)[1]
        state.approvedIds.add(iid)
        return send(200, { approved: true })
      }
      if (/\/merge_requests\/(\d+)\/approvals$/.test(gp)) {
        const iid = +gp.match(/\/merge_requests\/(\d+)\/approvals$/)[1]
        const app = state.approvedIds.has(iid)
        return send(200, {
          approvals_required: 1,
          approved_by: app ? [{ user: { username: curUser } }] : [],
          user_has_approved: app
        })
      }
      if (/\/merge_requests\/(\d+)$/.test(gp)) {
        const iid = +gp.match(/\/merge_requests\/(\d+)$/)[1]
        const st = state.ciById?.get(iid) || 'success'
        const fin = state.ciFinishedById?.get(iid) || null
        return send(200, { iid, project_id: 5, head_pipeline: { status: st, ...(fin ? { finished_at: fin } : {}) } })
      }
      if (/^\/projects\/[^/]+$/.test(gp)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
      if (/protected_branches/.test(gp)) return send(200, [])
      return send(200, [])
    }

    if (kind === 'github') {
      if (p === '/user') return send(200, { login: curUser })
      if (p === '/search/issues') {
        if (state.badShape) return send(200, { message: 'maintenance' })
        const q = u.searchParams.get('q') || ''
        const et = state.sendEtags ? { ETag: 'W/"search-gh"' } : {}
        if (/is:merged/.test(q)) return send(200, { items: [] }, et)
        return send(
          200,
          {
            items: curItems.map((x) => ({
              html_url: `https://${host}/o/r/pull/${x.n}`,
              number: x.n,
              title: x.title,
              repository_url: 'https://api.github.com/repos/o/r',
              user: { login: x.author },
              updated_at: x.updated,
              state: 'open',
              draft: false,
              labels: [],
              comments: 0,
              assignees: []
            }))
          },
          et
        )
      }
      if (/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.test(p)) {
        const num = +p.match(/\/pulls\/(\d+)$/)[1]
        const found = curItems.find((x) => x.n === num)
        return send(200, { number: num, head: { sha: found?.sha || `sha${num}` }, state: 'open' }, state.sendEtags ? { ETag: `W/"pull-${num}"` } : {})
      }
      if (/\/pulls\/(\d+)\/reviews$/.test(p)) {
        const num = +p.match(/\/pulls\/(\d+)\/reviews$/)[1]
        return send(200, state.approvedIds.has(num) ? [{ user: { login: curUser }, state: 'APPROVED' }] : [], state.sendEtags ? { ETag: `W/"rev-${num}"` } : {})
      }
      if (/\/commits\/([^/]+)\/check-runs$/.test(p)) {
        const sha = p.match(/\/commits\/([^/]+)\/check-runs$/)[1]
        const info = state.ciBySha?.get(sha) || { status: 'completed', conclusion: 'success' }
        return send(200, { check_runs: [info] }, state.sendEtags ? { ETag: `W/"cr-${sha}"` } : {})
      }
      if (/\/status$/.test(p)) return send(200, { statuses: [] })
      if (/^\/repos\/[^/]+\/[^/]+$/.test(p)) return send(200, { permissions: { push: true } })
      return send(200, [])
    }

    if (kind === 'bitbucket') {
      const bp = p.replace(/^\/2\.0/, '')
      const meObj = { uuid: `{${curUser}-uuid}`, nickname: curUser, display_name: curUser }
      if (bp === '/user') {
        if (state.noAccount) return send(403, { type: 'error', error: { message: 'missing account scope' } })
        return send(200, meObj)
      }
      if (/\/pullrequests$/.test(bp)) {
        if (state.badShape) return send(200, { message: 'maintenance' })
        const repoMatch = bp.match(/^\/repositories\/([^/]+\/[^/]+)\/pullrequests$/)
        const repoName = repoMatch ? repoMatch[1] : 'ws/app'
        const mkPr = (x) => ({
          id: x.n,
          title: x.title,
          state: 'OPEN',
          author: x.author === curUser ? meObj : { uuid: '{ann-uuid}', nickname: 'ann', display_name: 'Ann' },
          reviewers: x.n <= 4 ? [meObj] : [],
          participants: [],
          source: { branch: { name: `b${x.n}` }, commit: { hash: x.sha || `sha${x.n}` } },
          destination: { branch: { name: 'main' }, repository: { full_name: repoName } },
          links: { html: { href: `https://${host}/${repoName}/pull-requests/${x.n}` } },
          created_on: x.updated,
          updated_on: x.updated,
          comment_count: 0,
          draft: false
        })
        if (state.paged && repoMatch) {
          const pg = +(u.searchParams.get('page') || 1)
          if (pg === 1) {
            return send(200, {
              values: curItems.slice(0, 1).map(mkPr),
              pagelen: 1,
              next: `http://127.0.0.1:${port}/2.0${bp}?state=OPEN&page=2`
            })
          }
          if (state.page2Mode === '500') return send(500, { error: { message: 'server error' } })
          if (state.page2Mode === 'badShape') return send(200, { message: 'maintenance' })
          if (state.page2Mode === '429') return send(429, { error: { message: 'rate limit' } }, { 'retry-after': '60' })
          return send(200, { values: curItems.slice(1).map(mkPr), pagelen: 50 })
        }
        return send(200, { values: curItems.map(mkPr) })
      }
      if (bp.startsWith('/pullrequests/')) return send(200, { values: [] })
      if (/\/pullrequests\/(\d+)\/statuses$/.test(bp)) {
        const id = +bp.match(/\/pullrequests\/(\d+)\/statuses$/)[1]
        const st = state.ciById?.get(id) || 'SUCCESSFUL'
        const fin = state.ciFinishedById?.get(id) || null
        return send(200, { values: [{ state: st, ...(fin ? { updated_on: fin } : {}) }] })
      }
      if (bp.startsWith('/user/permissions/repositories')) return send(200, { values: [{ permission: 'write' }] })
      return send(200, { values: [] })
    }
    send(404, { message: 'unknown' })
  }

  let server = null
  const createHttp = () =>
    http.createServer((rq, rs) => {
      const u = new URL(rq.url, 'http://127.0.0.1')
      if (state.hold) {
        state.held.push(() => handle(rq, rs, u))
        return
      }
      if (state.delayMs > 0) {
        setTimeout(() => handle(rq, rs, u), state.delayMs)
        return
      }
      handle(rq, rs, u)
    })

  return {
    state,
    log: serverLog,
    get port() {
      return port
    },
    get requests() {
      return requests
    },
    resetCounts() {
      requests = 0
      serverLog.length = 0
    },
    releaseAll() {
      state.hold = false
      const q = state.held.splice(0)
      for (const fn of q) fn()
    },
    async listen(fixedPort = 0) {
      server = createHttp()
      await new Promise((r) => server.listen(fixedPort, '127.0.0.1', r))
      port = server.address().port
      return port
    },
    async close() {
      state.hold = false
      state.held.length = 0
      if (!server) return
      const s = server
      server = null
      await new Promise((r) => {
        s.closeAllConnections?.()
        s.close(r)
      })
    }
  }
}

function providerEnv(kind, srv) {
  const host = kind === 'github' ? 'github.com' : kind === 'bitbucket' ? 'bitbucket.org' : `127.0.0.1:${srv.port}`
  const protocol = kind === 'gitlab' ? 'http' : 'https'
  const apiBase =
    kind === 'github'
      ? `http://127.0.0.1:${srv.port}`
      : kind === 'bitbucket'
        ? `http://127.0.0.1:${srv.port}/2.0`
        : `http://127.0.0.1:${srv.port}/api/v4`
  const repoPath = kind === 'github' ? 'o/r' : kind === 'bitbucket' ? 'ws/app' : 'group/proj'
  const remoteUrl = `${protocol}://${host}/${repoPath}.git`
  return { host, protocol, origin: `${protocol}://${host}`, apiBase, remoteUrl }
}

// ==================== Phase 3 review findings M1 and M2 ====================

await check('M1a GitLab saved-login limit reaches reviews.list with host and resume time', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('m1a', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_M1A' }])
  srv.state.limitList = true
  const w = await startWorker({
    cacheOff: true,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const startMs = Date.now()
    const res = await w.handlers['reviews.list']({ repo })
    const elapsed = Date.now() - startMs
    assert(elapsed < 700, `GitLab saved-login limit should not sleep 800ms retrying (took ${elapsed}ms)`)
    assert(
      res.errors.some((e) => e.includes(host) && /lifts at|resume at|wait/i.test(e)),
      `expected limit error naming host and resume time, got ${JSON.stringify(res.errors)}`
    )
    assert(
      Array.isArray(res.holds) && res.holds.some((x) => x.host === host && x.until > t),
      `expected active hold for ${host}, got ${JSON.stringify(res.holds)}`
    )
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

await check('M1b GitLab CLI /user limit reaches reviews.list with host and resume time', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { host, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('m1b', remoteUrl, 'gitlab')
  writeCreds()
  srv.state.limitUser = true
  const w = await startWorker({
    cacheOff: true,
    clock: () => t,
    env: {
      GITX_API_KIND: 'gitlab',
      GIT_CONTROL_GLAB_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'gitlab',
      FAKE_FORGE_URL: `http://127.0.0.1:${srv.port}`
    }
  })
  try {
    const res = await w.handlers['reviews.list']({ repo })
    assert(
      !res.errors.some((e) => /not signed in/i.test(e)),
      `CLI /user limit must not report sign-in error: ${JSON.stringify(res.errors)}`
    )
    assert(
      res.errors.some((e) => e.includes(host) && /wait|resume|lifts/i.test(e)),
      `expected hold/limit error naming host and resume time, got ${JSON.stringify(res.errors)}`
    )
    assert(
      Array.isArray(res.holds) && res.holds.some((x) => x.host === host && x.until > t),
      `expected active hold for ${host}, got ${JSON.stringify(res.holds)}`
    )
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

await check('M2 Bitbucket limit or BudgetError on later page keeps last complete list and reports interruption', async () => {
  let t = T0
  const srv = createForgeServer('bitbucket', { items: 2 })
  srv.state.paged = true
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
  const repo = makeRepo('m2', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_M2' }])
  const cacheDir = newCacheDir('m2')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 200,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase, GITX_BB_RETRY: '10' }
  })
  try {
    // Load complete 2-page list (2 items)
    const first = await w.handlers['reviews.list']({ repo })
    assert(first.items.length === 2, `expected 2 items initially, got ${first.items.length}`)

    // Page 2 hits 429 limit on forced refresh -> must keep both items, never store truncated page 1
    srv.state.page2Mode = '429'
    const limited = await w.handlers['reviews.list']({ repo, fresh: true })
    assert(limited.items.length === 2, `expected both items kept after page 2 limit, got ${limited.items.length}`)
    assert(limited.cache?.failed === true, `expected cache.failed true, got ${JSON.stringify(limited.cache)}`)
    assert(
      Array.isArray(limited.holds) && limited.holds.some((x) => x.host === host && x.until > t),
      `expected hold reported for ${host}, got ${JSON.stringify(limited.holds)}`
    )
    assert(
      limited.errors.some((e) => /429|limit|wait|resume/i.test(e)),
      `expected interruption reported in errors, got ${JSON.stringify(limited.errors)}`
    )

    // Verify stored cache still has 2 items (not truncated to 1)
    t += 70_000 // hold expired
    srv.state.hold = true
    const afterCheck = await w.handlers['reviews.list']({ repo })
    assert(afterCheck.items.length === 2, `cached copy must still have 2 items, got ${afterCheck.items.length}`)
    srv.releaseAll()
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }

  // Part B: BudgetError on page 2 during background refresh keeps both items
  let t2 = T0
  const srv2 = createForgeServer('bitbucket', { items: 2 })
  srv2.state.paged = true
  await srv2.listen()
  const env2 = providerEnv('bitbucket', srv2)
  const repo2 = makeRepo('m2b', env2.remoteUrl, 'bitbucket')
  writeCreds([{ origin: env2.origin, token: 'TOK_M2B' }])
  const cacheDir2 = newCacheDir('m2b')
  const curMin = Math.floor(t2 / 60_000)
  // 690 + 9 pad = 699 -> page 1 spends slot 700, page 2 hits BudgetError
  const storage2 = new Map([['bb.count', { 'local|bitbucket.org': { [curMin]: 690 } }]])
  const w2 = await startWorker({
    storage: storage2,
    cacheDir: cacheDir2,
    clock: () => t2,
    inboxInterval: 200,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: env2.apiBase, GITX_BB_RETRY: '10' }
  })
  try {
    // Cold user load (not counted against 700) caches both items
    const init = await w2.handlers['reviews.list']({ repo: repo2 })
    assert(init.items.length === 2, `M2b expected 2 items initially, got ${init.items.length}`)

    // Make due -> background refresh runs: page 1 uses slot 700, page 2 hits BudgetError
    t2 += 500
    const due = await w2.handlers['reviews.list']({ repo: repo2 })
    assert(due.items.length === 2, 'M2b due call returns cached 2 items')
    await new Promise((r) => setTimeout(r, 150))

    // Next read (within interval) must still have BOTH items and failed: true
    const afterBg = await w2.handlers['reviews.list']({ repo: repo2 })
    assert(afterBg.items.length === 2, `M2b cached list must keep both items after page 2 BudgetError, got ${afterBg.items.length}`)
    assert(afterBg.cache?.failed === true, `M2b expected cache.failed true after page 2 BudgetError, got ${JSON.stringify(afterBg.cache)}`)
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv2.close()
  }
})

// ==================== Task 4.2: Inbox lists through the cache ====================

// (a) reload (gitlab, github, bitbucket + github cli with held auth check)
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2a reload (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 12 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`42a-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_42A_${kind}` }])
    const cacheDir = newCacheDir(`42a-${kind}`)
    const storage = new Map()
    const env = { GITX_API_KIND: kind, GITX_API_BASE: apiBase }

    const w1 = await startWorker({ storage, cacheDir, clock: () => t, env })
    try {
      const r1 = await w1.handlers['reviews.list']({ repo })
      assert(r1.items.length === 12, `expected 12 items on first load, got ${r1.items.length}`)
      assert(r1.cache && r1.cache.fromCache === false, `expected fromCache false on cold load, got ${JSON.stringify(r1.cache)}`)
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    // Restart with every server answer held
    srv.state.hold = true
    const w2 = await startWorker({ storage, cacheDir, clock: () => t, env })
    try {
      const startMs = Date.now()
      const r2 = await Promise.race([
        w2.handlers['reviews.list']({ repo }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('reviews.list waited for held server')), 1500))
      ])
      const elapsed = Date.now() - startMs
      assert(elapsed < 500, `expected answer within 500ms, took ${elapsed}ms`)
      assert(r2.items.length === 12, `expected 12 cached items, got ${r2.items.length}`)
      assert(r2.cache?.fromCache === true, `expected cache.fromCache === true, got ${JSON.stringify(r2.cache)}`)
    } finally {
      srv.releaseAll()
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  })
}

await check('4.2a reload (github cli with held auth check)', async () => {
  let t = T0
  const srv = createForgeServer('github', { items: 12 })
  await srv.listen()
  const repo = makeRepo('42a-ghcli', 'https://github.com/o/r.git', 'github')
  writeCreds()
  const cacheDir = newCacheDir('42a-ghcli')
  const storage = new Map()
  const env = {
    GITX_API_KIND: 'github',
    GIT_CONTROL_GH_BIN: FAKE_CLI,
    FAKE_FORGE_KIND: 'github',
    FAKE_FORGE_URL: `http://127.0.0.1:${srv.port}`,
    FAKE_FORGE_CLI_USER: 'ana',
    FAKE_FORGE_CLI_HOLD_AUTH: `http://127.0.0.1:${srv.port}/__hold-auth`
  }

  const w1 = await startWorker({ storage, cacheDir, clock: () => t, env })
  try {
    const r1 = await w1.handlers['reviews.list']({ repo })
    assert(r1.items.length === 12, `expected 12 items, got ${r1.items.length}`)
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  srv.state.hold = true
  const w2 = await startWorker({ storage, cacheDir, clock: () => t, env })
  try {
    const startMs = Date.now()
    const r2 = await Promise.race([
      w2.handlers['reviews.list']({ repo }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('reviews.list waited for held cli auth/server')), 1500))
    ])
    assert(Date.now() - startMs < 500, `expected <500ms`)
    assert(r2.items.length === 12, `expected 12 items, got ${r2.items.length}`)
    assert(r2.cache?.fromCache === true, `expected fromCache true, got ${JSON.stringify(r2.cache)}`)
  } finally {
    srv.releaseAll()
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// (b) nothing cached
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2b nothing cached (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 0 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`42b-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_42B_${kind}` }])
    const cacheDir = newCacheDir(`42b-${kind}`)
    const storage = new Map()
    srv.state.hold = true
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      let resolved = false
      const p = w.handlers['reviews.list']({ repo }).then((r) => {
        resolved = true
        return r
      })
      await new Promise((r) => setTimeout(r, 150))
      assert(!resolved, 'nothing cached must wait for server release')
      srv.releaseAll()
      const res = await p
      assert(res.cache?.fromCache === false, `expected fromCache false, got ${JSON.stringify(res.cache)}`)
      assert(res.items.length === 0, `expected 0 items, got ${res.items.length}`)
    } finally {
      srv.releaseAll()
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (c) empty inbox
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2c empty inbox (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 0 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`42c-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_42C_${kind}` }])
    const cacheDir = newCacheDir(`42c-${kind}`)
    const storage = new Map()
    const env = { GITX_API_KIND: kind, GITX_API_BASE: apiBase }

    const w1 = await startWorker({ storage, cacheDir, clock: () => t, env })
    try {
      const r1 = await w1.handlers['reviews.list']({ repo })
      assert(r1.items.length === 0, 'expected 0 items')
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    srv.state.hold = true
    const w2 = await startWorker({ storage, cacheDir, clock: () => t, env })
    try {
      const startMs = Date.now()
      const r2 = await Promise.race([
        w2.handlers['reviews.list']({ repo }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('empty inbox waited for server')), 1500))
      ])
      assert(Date.now() - startMs < 500, 'empty inbox must answer at once')
      assert(r2.items.length === 0, 'expected 0 items')
      assert(r2.cache?.fromCache === true, `expected fromCache true, got ${JSON.stringify(r2.cache)}`)
    } finally {
      srv.releaseAll()
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  })
}

// (d) one set for three callers (cold AND due)
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2d one set for three callers (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 2 })
    await srv.listen()
    const { host, protocol, origin, apiBase } = providerEnv(kind, srv)
    const repoA = makeRepo(`42d-${kind}-a`, `${protocol}://${host}/${kind === 'github' ? 'o/a' : kind === 'bitbucket' ? 'ws/a' : 'g/a'}.git`, kind)
    const repoB = makeRepo(`42d-${kind}-b`, `${protocol}://${host}/${kind === 'github' ? 'o/b' : kind === 'bitbucket' ? 'ws/b' : 'g/b'}.git`, kind)
    writeCreds([{ origin, token: `TOK_42D_${kind}` }])
    const cacheDir = newCacheDir(`42d-${kind}`)
    const storage = new Map()
    const workspaces = [
      { id: 'wa', kind: 'folder', name: 'a', path: repoA, hostId: 'local' },
      { id: 'wb', kind: 'folder', name: 'b', path: repoB, hostId: 'local' }
    ]
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      workspaces,
      inboxInterval: 200,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const checkUserCounts = (phase) => {
        const userReqs = srv.log.filter((x) => x.path.endsWith('/user'))
        assert(userReqs.length === 1, `${phase}: expected /user once, got ${userReqs.length}`)
        if (kind === 'gitlab') {
          const revReqs = srv.log.filter((x) => x.path.endsWith('/merge_requests') && x.query.includes('reviewer_username=') && x.query.includes('state=opened'))
          const asgReqs = srv.log.filter((x) => x.path.endsWith('/merge_requests') && x.query.includes('assignee_username=') && x.query.includes('state=opened'))
          const autReqs = srv.log.filter((x) => x.path.endsWith('/merge_requests') && x.query.includes('author_username=') && x.query.includes('state=opened'))
          assert(revReqs.length === 1 && asgReqs.length === 1 && autReqs.length === 1, `${phase}: expected each user list once, got ${revReqs.length}/${asgReqs.length}/${autReqs.length}`)
        } else if (kind === 'github') {
          const revReqs = srv.log.filter((x) => x.path === '/search/issues' && x.query.includes('review-requested'))
          const asgReqs = srv.log.filter((x) => x.path === '/search/issues' && x.query.includes('assignee'))
          const autReqs = srv.log.filter((x) => x.path === '/search/issues' && x.query.includes('author'))
          assert(revReqs.length === 1 && asgReqs.length === 1 && autReqs.length === 1, `${phase}: expected each user search once, got ${revReqs.length}/${asgReqs.length}/${autReqs.length}`)
        } else {
          const aReqs = srv.log.filter((x) => x.path.endsWith('/repositories/ws/a/pullrequests'))
          const bReqs = srv.log.filter((x) => x.path.endsWith('/repositories/ws/b/pullrequests'))
          assert(aReqs.length === 1 && bReqs.length === 1, `${phase}: expected each repo list once, got ${aReqs.length}/${bReqs.length}`)
        }
      }

      // Cold start: 3 concurrent callers (no repo, repo A, repo B)
      await Promise.all([
        w.handlers['reviews.list']({}),
        w.handlers['reviews.list']({ repo: repoA }),
        w.handlers['reviews.list']({ repo: repoB })
      ])
      checkUserCounts('cold')

      // Due refresh: advance past interval, 3 concurrent callers
      srv.resetCounts()
      t += 500
      await Promise.all([
        w.handlers['reviews.list']({}),
        w.handlers['reviews.list']({ repo: repoA }),
        w.handlers['reviews.list']({ repo: repoB })
      ])
      await new Promise((r) => setTimeout(r, 150))
      checkUserCounts('due')
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (e) not due
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2e not due (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 3 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`42e-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_42E_${kind}` }])
    const cacheDir = newCacheDir(`42e-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      inboxInterval: null, // unset -> 180_000 ms
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      await w.handlers['reviews.list']({ repo })
      srv.resetCounts()
      t += 20_000
      const r2 = await w.handlers['reviews.list']({ repo })
      await new Promise((r) => setTimeout(r, 50))
      assert(srv.requests === 0, `expected 0 requests at +20s, got ${srv.requests}`)
      assert(r2.cache?.fromCache === true && r2.items.length === 3, `expected cached 3 items`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (f) offline + (g) back online + (r) outage attempts
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2f/g/r offline, outage attempts, back online (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 12 })
    const port = await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`42f-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_42F_${kind}` }])
    const cacheDir = newCacheDir(`42f-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      inboxInterval: 200,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase, GITX_BB_RETRY: '10' }
    })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 12, 'initial 12 items')
      const origAt = r1.cache.at

      // Bring server down (refuses connections) for 3 intervals
      await srv.close()
      for (let i = 1; i <= 3; i++) {
        t += 500
        await w.handlers['reviews.list']({ repo })
        await new Promise((r) => setTimeout(r, 120))
      }
      const duringOutage = await w.handlers['reviews.list']({ repo })
      assert(duringOutage.items.length === 12, `expected 12 items during outage, got ${duringOutage.items.length}`)
      assert(duringOutage.cache?.failed === true, `expected cache.failed true during outage, got ${JSON.stringify(duringOutage.cache)}`)
      assert(duringOutage.cache?.at === origAt, `expected old cache.at ${origAt}, got ${duringOutage.cache?.at}`)

      // Also verify no inline retry within one interval during a failing background refresh (r)
      await srv.listen(port)
      srv.state.badShape = true // causes every list fetch to fail
      srv.resetCounts()
      for (let i = 1; i <= 3; i++) {
        const before = srv.log.length
        t += 500
        await w.handlers['reviews.list']({ repo })
        await new Promise((r) => setTimeout(r, 120))
        const intervalReqs = srv.log.slice(before).filter((x) => !x.path.endsWith('/user'))
        const counts = new Map()
        for (const r of intervalReqs) {
          const k = r.path + r.query
          counts.set(k, (counts.get(k) || 0) + 1)
        }
        for (const [k, n] of counts) {
          assert(n === 1, `interval ${i}: list ${k} was attempted ${n} times (expected 1, no inline retry in background)`)
        }
      }

      // (g) back online: next refresh succeeds -> cache.failed is false
      srv.state.badShape = false
      t += 500
      await w.handlers['reviews.list']({ repo })
      await new Promise((r) => setTimeout(r, 150))
      const recovered = await w.handlers['reviews.list']({ repo })
      assert(recovered.cache?.failed === false, `expected cache.failed false after recovery, got ${JSON.stringify(recovered.cache)}`)
      assert(recovered.items.length === 12, 'expected 12 items after recovery')
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (h) unknown shape
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2h unknown shape (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 4 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`42h-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_42H_${kind}` }])
    const cacheDir = newCacheDir(`42h-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      inboxInterval: 200,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 4, 'initial 4 items')
      srv.state.badShape = true
      t += 500
      await w.handlers['reviews.list']({ repo })
      await new Promise((r) => setTimeout(r, 120))
      const r2 = await w.handlers['reviews.list']({ repo })
      assert(r2.items.length === 4, `cached items must stay on unknown shape, got ${r2.items.length}`)
      assert(r2.cache?.failed === true, `expected cache.failed true, got ${JSON.stringify(r2.cache)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (i) token replaced, same account
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2i token replaced, same account (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 3 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`42i-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_42I_OLD_${kind}` }])
    const cacheDir = newCacheDir(`42i-${kind}`)
    const storage = new Map()
    const env = { GITX_API_KIND: kind, GITX_API_BASE: apiBase }

    const w1 = await startWorker({ storage, cacheDir, clock: () => t, env })
    try {
      await w1.handlers['reviews.list']({ repo })
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    // Token replaced, restart, server held
    writeCreds([{ origin, token: `TOK_42I_NEW_${kind}` }])
    srv.state.hold = true
    const w2 = await startWorker({ storage, cacheDir, clock: () => t, env })
    try {
      let resolved = false
      const p = w2.handlers['reviews.list']({ repo }).then((r) => {
        resolved = true
        return r
      })
      await new Promise((r) => setTimeout(r, 150))
      assert(!resolved, 'new token must not serve old token cache')
      srv.releaseAll()
      const r2 = await p
      assert(r2.cache?.fromCache === false, `expected fromCache false, got ${JSON.stringify(r2.cache)}`)
      const r3 = await w2.handlers['reviews.list']({ repo })
      assert(r3.cache?.fromCache === true, `expected fromCache true on next call, got ${JSON.stringify(r3.cache)}`)
    } finally {
      srv.releaseAll()
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  })
}

// (j) another login
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2j another login (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 2, user: 'alice', prefix: 'Alice' })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`42j-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_ALICE_${kind}` }])
    const cacheDir = newCacheDir(`42j-${kind}`)
    const storage = new Map()
    const env = { GITX_API_KIND: kind, GITX_API_BASE: apiBase }

    const w1 = await startWorker({ storage, cacheDir, clock: () => t, env })
    try {
      const r1 = await w1.handlers['reviews.list']({ repo })
      assert(r1.items.every((x) => x.title.startsWith('Alice')), 'expected Alice items')
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    // Switch to Bob, restart, hold server
    writeCreds([{ origin, token: `TOK_BOB_${kind}` }])
    srv.state.user = 'bob'
    srv.state.items = 0
    srv.state.extraItems = [{ n: 99, title: 'Bob PR 99', author: 'bob', updated: '2026-12-01T10:00:00Z' }]
    srv.state.hold = true
    const w2 = await startWorker({ storage, cacheDir, clock: () => t, env })
    try {
      let resolved = false
      const p = w2.handlers['reviews.list']({ repo }).then((r) => {
        resolved = true
        return r
      })
      await new Promise((r) => setTimeout(r, 150))
      assert(!resolved, 'login B must not resolve before server release')
      srv.releaseAll()
      const r2 = await p
      assert(r2.items.length === 1 && r2.items[0].title === 'Bob PR 99', `expected only Bob items, got ${JSON.stringify(r2.items.map((x) => x.title))}`)
    } finally {
      srv.releaseAll()
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  })
}

// (k) two logins in one worker (github desktop A vs remote srv-b B)
await check('4.2k two logins in one worker', async () => {
  let t = T0
  const srv = createForgeServer('github', { items: 0 })
  srv.state.byAuth = new Map([
    ['Bearer TOK_DESK_A', { user: 'alice', items: [{ n: 1, title: 'Desk Alice PR', author: 'alice', updated: '2026-12-01T10:00:00Z' }] }],
    ['Bearer TOK_REM_B', { user: 'bob', items: [{ n: 2, title: 'Remote Bob PR', author: 'bob', updated: '2026-12-01T10:00:00Z' }] }]
  ])
  await srv.listen()
  const localRepo = makeRepo('42k-local', 'https://github.com/o/r.git', 'github')
  const remoteRepo = makeRepo('42k-remote', 'https://github.com/o/r.git', 'github')
  const homeB = path.join(W, 'remote-home-42k')
  fs.mkdirSync(homeB, { recursive: true })
  writeCreds([{ origin: 'https://github.com', token: 'TOK_DESK_A' }])
  writeCreds([{ origin: 'https://github.com', token: 'TOK_REM_B' }], path.join(homeB, '.gitconfig'))
  const cacheDir = newCacheDir('42k')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 60_000,
    env: {
      GITX_API_KIND: 'github',
      GITX_API_BASE: `http://127.0.0.1:${srv.port}`,
      FAKE_SSH_HOMES: JSON.stringify({ 'srv-b': homeB }),
      FAKE_ORCA_ENVS: JSON.stringify([])
    }
  })
  try {
    const remoteLoc = `ssh://srv-b${remoteRepo}`
    // Order 1: A then B
    const rA1 = await w.handlers['reviews.list']({ repo: localRepo })
    const rB1 = await w.handlers['reviews.list']({ repo: remoteLoc })
    assert(rA1.items.length === 1 && rA1.items[0].title === 'Desk Alice PR', `order 1 A: ${JSON.stringify(rA1.items.map((x) => x.title))}`)
    assert(rB1.items.length === 1 && rB1.items[0].title === 'Remote Bob PR', `order 1 B: ${JSON.stringify(rB1.items.map((x) => x.title))}`)
    // Order 2 (from cache): B then A
    const rB2 = await w.handlers['reviews.list']({ repo: remoteLoc })
    const rA2 = await w.handlers['reviews.list']({ repo: localRepo })
    assert(rB2.items.length === 1 && rB2.items[0].title === 'Remote Bob PR', `order 2 B: ${JSON.stringify(rB2.items.map((x) => x.title))}`)
    assert(rA2.items.length === 1 && rA2.items[0].title === 'Desk Alice PR', `order 2 A: ${JSON.stringify(rA2.items.map((x) => x.title))}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (l) access revoked
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`4.2l access revoked (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 3 })
    await srv.listen()
    const { host, origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`42l-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_42L_${kind}` }])
    const cacheDir = newCacheDir(`42l-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      inboxInterval: 200,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 3, 'initial 3 items')
      srv.state.status = 401
      t += 500
      await w.handlers['reviews.list']({ repo })
      await new Promise((r) => setTimeout(r, 150))
      const r2 = await w.handlers['reviews.list']({ repo })
      assert(r2.items.filter((x) => x.host === host).length === 0, `expected 0 items for revoked host, got ${r2.items.length}`)
      assert(r2.errors.some((e) => e.includes(host)), `expected errors entry for ${host}, got ${JSON.stringify(r2.errors)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (m) one host of two (github and gitlab both registered; only gitlab answers 401; github items stay)
await check('4.2m one host of two', async () => {
  let t = T0
  let gl401 = false
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname
    // Route GitHub (/user, /search/issues, /repos/...) and GitLab (/api/v4/...) on one port via host/path
    if (p.startsWith('/api/v4/')) {
      if (gl401) return send(401, { message: '401 Unauthorized' })
      const gp = p.replace(/^\/api\/v4/, '')
      if (gp === '/user') return send(200, { username: 'me' })
      if (/\/merge_requests$/.test(gp)) {
        if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
        return send(200, [{ iid: 10, project_id: 5, title: 'GL MR 10', author: { username: 'me' }, state: 'opened', web_url: `http://127.0.0.1:${srv.port}/g/p/-/merge_requests/10`, references: { full: 'g/p!10' }, source_branch: 'f', target_branch: 'main', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z', reviewers: [], assignees: [] }], { 'x-total': '1' })
      }
      if (/\/approvals$/.test(gp)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
      return send(200, {})
    }
    if (p === '/user') return send(200, { login: 'me' })
    if (p === '/search/issues') {
      if (/is:merged/.test(u.searchParams.get('q') || '')) return send(200, { items: [] })
      return send(200, { items: [{ html_url: 'https://github.com/o/r/pull/20', number: 20, title: 'GH PR 20', repository_url: 'https://api.github.com/repos/o/r', user: { login: 'me' }, updated_at: '2026-12-01T10:00:00Z', state: 'open' }] })
    }
    if (/\/reviews$/.test(p)) return send(200, [])
    if (/\/check-runs$/.test(p)) return send(200, { check_runs: [] })
    if (/\/status$/.test(p)) return send(200, { statuses: [] })
    send(200, { permissions: { push: true }, head: { sha: 'abc' } })
  })
  const glHost = `127.0.0.1:${srv.port}`
  const ghRepo = makeRepo('42m-gh', 'https://github.com/o/r.git', 'github')
  const glRepo = makeRepo('42m-gl', `http://${glHost}/g/p.git`, 'gitlab')
  writeCreds([
    { origin: 'https://github.com', token: 'TOK_42M_GH' },
    { origin: `http://${glHost}`, token: 'TOK_42M_GL' }
  ])
  const cacheDir = newCacheDir('42m')
  const storage = new Map()
  // Use GitHub via CLI (points to srv) and GitLab via git login (points to http://127.0.0.1:port/api/v4 without GITX_API_BASE)
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 200,
    workspaces: [
      { id: 'wgh', kind: 'folder', name: 'gh', path: ghRepo, hostId: 'local' },
      { id: 'wgl', kind: 'folder', name: 'gl', path: glRepo, hostId: 'local' }
    ],
    env: {
      GITX_API_KIND: undefined,
      GITX_API_BASE: undefined,
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: `http://127.0.0.1:${srv.port}`,
      FAKE_FORGE_CLI_USER: 'me'
    }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo: glRepo })
    assert(r1.items.some((x) => x.provider === 'github'), `expected github items initially, got ${JSON.stringify(r1.items)}`)
    assert(r1.items.some((x) => x.provider === 'gitlab'), `expected gitlab items initially`)

    gl401 = true
    t += 500
    await w.handlers['reviews.list']({ repo: glRepo })
    await new Promise((r) => setTimeout(r, 150))
    const r2 = await w.handlers['reviews.list']({ repo: glRepo })
    assert(!r2.items.some((x) => x.provider === 'gitlab'), `revoked gitlab items must be gone`)
    assert(r2.items.some((x) => x.provider === 'github' && x.number === 20), `github items must stay`)
    assert(r2.errors.some((e) => e.includes(glHost)), `errors must name gitlab host, got ${JSON.stringify(r2.errors)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (n) no permission for one list (gitlab) + (q) no fallback after 403
await check('4.2n/q no permission for one list and no fallback after 403', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', {
    items: 2,
    projectItems: {
      'group/proj': [{ n: 1, title: 'Main MR 1', author: 'me', updated: '2026-12-01T10:00:00Z', repo: 'group/proj', projectId: 5 }],
      'group/secret': [{ n: 50, title: 'Secret MR 50', author: 'ann', updated: '2026-12-01T10:00:00Z', repo: 'group/secret', projectId: 9 }]
    }
  })
  await srv.listen()
  const { host, origin, apiBase } = providerEnv('gitlab', srv)
  const repoMain = makeRepo('42n-main', `http://${host}/group/proj.git`, 'gitlab')
  const repoSecret = makeRepo('42n-secret', `http://${host}/group/secret.git`, 'gitlab')
  writeCreds([{ origin, token: 'TOK_42N' }])
  const cacheDir = newCacheDir('42n')
  const storage = new Map()
  const workspaces = [
    { id: 'wm', kind: 'folder', name: 'proj', path: repoMain, hostId: 'local' },
    { id: 'ws', kind: 'folder', name: 'secret', path: repoSecret, hostId: 'local' }
  ]
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces,
    inboxInterval: 200,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo: repoMain })
    assert(r1.items.some((x) => x.number === 50), `expected Secret MR 50 initially`)
    assert(r1.items.some((x) => x.number === 1), `expected Main MR 1 initially`)

    // (n) group/secret answers 403
    srv.state.denyProjectPath = 'group/secret'
    t += 500
    await w.handlers['reviews.list']({ repo: repoMain })
    await new Promise((r) => setTimeout(r, 150))
    const r2 = await w.handlers['reviews.list']({ repo: repoMain })
    assert(!r2.items.some((x) => x.number === 50), `secret project items must be gone after 403`)
    assert(r2.items.some((x) => x.number === 1), `other lists items must stay`)
    assert(r2.errors.some((e) => e.includes('group/secret') || /403/.test(e)), `errors must name denied list, got ${JSON.stringify(r2.errors)}`)

    // (q) no fallback after 403: server goes offline on later refresh -> secret items must NOT come back
    await srv.close()
    t += 500
    await w.handlers['reviews.list']({ repo: repoMain })
    await new Promise((r) => setTimeout(r, 150))
    const r3 = await w.handlers['reviews.list']({ repo: repoMain })
    assert(!r3.items.some((x) => x.number === 50), `secret project items must not return after failed refresh`)
    assert(r3.items.some((x) => x.number === 1), `other cached items stay`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (o) bitbucket without account scope
await check('4.2o bitbucket without account scope', async () => {
  let t = T0
  const srv = createForgeServer('bitbucket', { items: 3 })
  srv.state.noAccount = true
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
  const repo = makeRepo('42o', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_42O' }])
  const cacheDir = newCacheDir('42o')
  const storage = new Map()
  const env = { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }

  const w1 = await startWorker({ storage, cacheDir, clock: () => t, env })
  try {
    const r1 = await w1.handlers['reviews.list']({ repo })
    assert(r1.items.length === 3, `expected 3 PRs, got ${r1.items.length}`)
    assert(r1.errors.length === 0, `expected no errors, got ${JSON.stringify(r1.errors)}`)
    const ctx = await w1.mod._test.ctxFor({ kind: 'bitbucket', host: 'bitbucket.org', protocol: 'https' }, null, 'git')
    assert(!w1.mod._test.hostBlocked(ctx), 'host must not be blocked on Bitbucket /user 403')
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Restart with server held: cached per-repo lists and cached /user 403 answer immediately
  srv.state.hold = true
  const w2 = await startWorker({ storage, cacheDir, clock: () => t, env })
  try {
    const r2 = await Promise.race([
      w2.handlers['reviews.list']({ repo }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('waited on held server')), 1500))
    ])
    assert(r2.items.length === 3 && r2.cache?.fromCache === true, `expected 3 cached items, got ${r2.items.length} fromCache=${r2.cache?.fromCache}`)
  } finally {
    srv.releaseAll()
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// (p) page two fails (bitbucket: 500 and 200 non-list)
await check('4.2p page two fails (bitbucket)', async () => {
  let t = T0
  const srv = createForgeServer('bitbucket', { items: 3 })
  srv.state.paged = true
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
  const repo = makeRepo('42p', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_42P' }])
  const cacheDir = newCacheDir('42p')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 200,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase, GITX_BB_RETRY: '10' }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 3, `expected 3 items across 2 pages, got ${r1.items.length}`)

    // Page 2 answers 500
    srv.state.page2Mode = '500'
    t += 500
    await w.handlers['reviews.list']({ repo })
    await new Promise((r) => setTimeout(r, 150))
    const r2 = await w.handlers['reviews.list']({ repo })
    assert(r2.items.length === 3, `page 2 500 must not replace cached 3 items with page 1 alone, got ${r2.items.length}`)
    assert(r2.cache?.failed === true, `expected cache.failed true after page 2 500`)

    // Recover, then page 2 answers 200 with body that is no list
    srv.state.page2Mode = 'ok'
    t += 500
    await w.handlers['reviews.list']({ repo })
    await new Promise((r) => setTimeout(r, 150))
    srv.state.page2Mode = 'badShape'
    t += 500
    await w.handlers['reviews.list']({ repo })
    await new Promise((r) => setTimeout(r, 150))
    const r3 = await w.handlers['reviews.list']({ repo })
    assert(r3.items.length === 3, `page 2 non-list must not replace cached 3 items, got ${r3.items.length}`)
    assert(r3.cache?.failed === true, `expected cache.failed true after page 2 non-list`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// ==================== Task 4.3: The background poll, the status bar and the change message ====================

// (a) status bar at once
await check('4.3a status bar at once', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 5 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('43a', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_43A' }])
  const cacheDir = newCacheDir('43a')
  const storage = new Map()
  const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]
  const env = { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }

  const w1 = await startWorker({ storage, cacheDir, clock: () => t, workspaces, withStatusBar: true, inboxInterval: 60_000, env })
  try {
    await w1.handlers['reviews.list']({ repo })
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Restart with every server answer held: status bar shows cached count within 500ms of ready
  srv.state.hold = true
  const w2 = await startWorker({ storage, cacheDir, clock: () => t, workspaces, withStatusBar: true, inboxInterval: 60_000, env })
  try {
    const startMs = Date.now()
    while (!w2.barUpdates.some((b) => b.id === 'reviews' && b.text.includes('MR/PR 5')) && Date.now() - startMs < 500) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const revBar = w2.barUpdates.filter((b) => b.id === 'reviews').pop()
    assert(revBar && revBar.visible === true && revBar.text.includes('MR/PR 5'), `expected status bar MR/PR 5 within 500ms of ready, got ${JSON.stringify(w2.barUpdates)}`)
  } finally {
    srv.releaseAll()
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// (b) no panel open + (c) change is posted once + (d) no post when unchanged
await check('4.3b/c/d no panel open, change is posted once, no post when unchanged', async () => {
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('43bcd', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_43BCD' }])
  const cacheDir = newCacheDir('43bcd')
  const storage = new Map()
  const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]
  const env = { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }

  const w = await startWorker({
    storage,
    cacheDir,
    workspaces,
    withStatusBar: true,
    inboxInterval: 200,
    env
  })
  try {
    // Wait for initial background poll to complete (no reviews.list call from test!)
    const tStart = Date.now()
    while (!w.barUpdates.some((b) => b.id === 'reviews' && b.text.includes('MR/PR 2')) && Date.now() - tStart < 2000) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert(w.barUpdates.some((b) => b.id === 'reviews' && b.text.includes('MR/PR 2')), `initial status bar missing MR/PR 2: ${JSON.stringify(w.barUpdates)}`)

    // Wait a brief moment for any initial post to flush, then test (d) two intervals with no server change post nothing
    await new Promise((r) => setTimeout(r, 150))
    const postsBeforeQuiet = w.posts.filter((p) => p.name === 'reviews.changed').length
    await new Promise((r) => setTimeout(r, 500))
    const postsAfterQuiet = w.posts.filter((p) => p.name === 'reviews.changed').length
    assert(postsAfterQuiet === postsBeforeQuiet, `4.3d unchanged intervals must post nothing, got ${postsAfterQuiet - postsBeforeQuiet}`)

    // (b) & (c) Server adds a merge request assigned to the person: within two intervals status bar rises and reviews.changed posted once
    srv.state.extraItems = [{ n: 99, title: 'New Assigned MR', author: 'ann', reviewer: 'me', updated: '2026-12-01T12:00:00Z' }]
    const postsBeforeChange = w.posts.filter((p) => p.name === 'reviews.changed').length
    const deadline = Date.now() + 700
    while (!w.barUpdates.some((b) => b.id === 'reviews' && b.text.includes('MR/PR 3')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    const latestBar = w.barUpdates.filter((b) => b.id === 'reviews').pop()
    assert(latestBar && latestBar.text.includes('MR/PR 3'), `4.3b status bar count should rise to MR/PR 3, got ${JSON.stringify(latestBar)}`)
    // Allow 100ms debounce window to flush
    await new Promise((r) => setTimeout(r, 150))
    const changePosts = w.posts.filter((p) => p.name === 'reviews.changed').length - postsBeforeChange
    assert(changePosts === 1, `4.3c expected reviews.changed posted exactly once, got ${changePosts}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (e) interval (tightened for A6: must refresh every tick, not every second tick)
await check('4.3e interval', async () => {
  const srv = createForgeServer('gitlab', { items: 2 })
  srv.state.delayMs = 25
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('43e', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_43E' }])
  const cacheDir = newCacheDir('43e')
  const storage = new Map()
  const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]

  const w = await startWorker({
    storage,
    cacheDir,
    workspaces,
    withStatusBar: true,
    inboxInterval: 200,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await new Promise((r) => setTimeout(r, 3000))
    const revRounds = srv.log.filter((x) => x.path.endsWith('/merge_requests') && x.query.includes('reviewer_username=') && x.query.includes('state=opened')).length
    assert(revRounds >= 11 && revRounds <= 18, `expected 11 to 18 rounds in 3s with GITX_INBOX_INTERVAL=200 (half rate fails), got ${revRounds}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (f) poll and two tabs
await check('4.3f poll and two tabs', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('43f', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_43F' }])
  const cacheDir = newCacheDir('43f')
  const storage = new Map()
  const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]

  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces,
    withStatusBar: true,
    inboxInterval: 60_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    // Initial cold load
    await w.handlers['reviews.list']({ repo })
    srv.resetCounts()
    // Make due, then fire poll tick + two tab reviews.list calls within 50ms
    t += 61_000
    const pTick = w.mod._test.tick()
    const pTab1 = w.handlers['reviews.list']({ repo })
    await new Promise((r) => setTimeout(r, 10))
    const pTab2 = w.handlers['reviews.list']({ repo })
    await Promise.all([pTick, pTab1, pTab2])
    const revReqs = srv.log.filter((x) => x.path.endsWith('/merge_requests') && x.query.includes('reviewer_username=') && x.query.includes('state=opened')).length
    const asgReqs = srv.log.filter((x) => x.path.endsWith('/merge_requests') && x.query.includes('assignee_username=') && x.query.includes('state=opened')).length
    const autReqs = srv.log.filter((x) => x.path.endsWith('/merge_requests') && x.query.includes('author_username=') && x.query.includes('state=opened')).length
    assert(revReqs === 1 && asgReqs === 1 && autReqs === 1, `expected 1 set of list requests, got ${revReqs}/${asgReqs}/${autReqs}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (g) after an action (reviews.act approve + checkReviews command)
await check('4.3g after an action', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('43g', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_43G' }])
  const cacheDir = newCacheDir('43g')
  const storage = new Map()
  const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]

  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces,
    withStatusBar: true,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 1 && !r1.items[0].myApproved, `expected unapproved item initially, got ${JSON.stringify(r1.items[0])}`)

    // Approve action -> starts one forced refresh asynchronously (A11) -> next reviews.list shows approval
    srv.resetCounts()
    await w.handlers['reviews.act']({ ...r1.items[0], action: 'approve' })
    const deadline = Date.now() + 2000
    let r2 = null
    while (Date.now() < deadline) {
      r2 = await w.handlers['reviews.list']({ repo })
      if (r2.items[0]?.myApproved === true) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const revAfterAct = srv.log.filter((x) => x.path.endsWith('/merge_requests') && x.query.includes('reviewer_username=') && x.query.includes('state=opened')).length
    assert(revAfterAct === 1, `expected 1 forced refresh after approve, got ${revAfterAct}`)
    assert(r2.items[0].myApproved === true, `next reviews.list should show approval, got ${JSON.stringify(r2.items[0])}`)

    // 5 seconds later (well inside 180s interval): checkReviews command still forces the list requests
    srv.resetCounts()
    t += 5_000
    await w.commands.checkReviews()
    const revAfterCheck = srv.log.filter((x) => x.path.endsWith('/merge_requests') && x.query.includes('reviewer_username=') && x.query.includes('state=opened')).length
    assert(revAfterCheck === 1, `checkReviews must send list requests even when copy is 5s old, got ${revAfterCheck}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (h) bitbucket interval (30 repos, simulated hour <= 700 background requests, every repo refreshed >= 1)
await check('4.3h bitbucket interval', async () => {
  let t = T0
  const srv = createForgeServer('bitbucket', { items: 1 })
  await srv.listen()
  const { host, protocol, origin, apiBase } = providerEnv('bitbucket', srv)
  const repos = Array.from({ length: 30 }, (_, i) => makeRepo(`43h-bb-${i}`, `${protocol}://${host}/ws/r${i}.git`, 'bitbucket'))
  const workspaces = repos.map((p, i) => ({ id: `w-${i}`, kind: 'folder', name: `r${i}`, path: p, hostId: 'local' }))
  writeCreds([{ origin, token: 'TOK_43H' }])
  const cacheDir = newCacheDir('43h')
  const storage = new Map()

  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces,
    withStatusBar: true,
    inboxInterval: null, // unset -> 180_000 base
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
  })
  try {
    srv.resetCounts()
    // Simulate 1 hour: tick once per simulated minute (60 ticks)
    for (let m = 0; m < 60; m++) {
      await w.mod._test.tick()
      t += 60_000
    }
    const ans = await w.handlers['reviews.list']({ repo: repos[0] })
    assert(ans.cache.interval >= 180_000, `expected interval >= 180000, got ${ans.cache.interval}`)
    assert(srv.requests <= 700, `expected <= 700 background requests in 1 simulated hour, got ${srv.requests}`)
    for (let i = 0; i < 30; i++) {
      const hit = srv.log.some((x) => x.path.endsWith(`/repositories/ws/r${i}/pullrequests`))
      assert(hit, `repo ws/r${i} was never refreshed`)
    }
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (i) mixed providers (GitLab + Bitbucket with ~6 min planned interval over 1 simulated hour)
await check('4.3i mixed providers', async () => {
  let t = T0
  let glReqs = 0
  let bbReqs = 0
  const glSrv = createForgeServer('gitlab', { items: 1 })
  const bbSrv = createForgeServer('bitbucket', { items: 1 })
  await glSrv.listen()
  await bbSrv.listen()
  // Combined proxy so GitLab uses http://127.0.0.1:glPort/api/v4 (direct) and Bitbucket uses GITX_API_BASE?
  // Note: without GITX_API_BASE, GitLab hits http://127.0.0.1:<glPort>/api/v4 directly, while Bitbucket hits api.bitbucket.org.
  // So route BOTH through one HTTP server by path prefix (/api/v4/... -> GitLab, /2.0/... -> Bitbucket) using GITX_API_BASE=http://127.0.0.1:<port>!
  // Wait: forgeApi adds apiPath starting with '/' to apiBase(where). With GITX_API_BASE unset:
  // GitLab uses `${where.protocol}://${where.host}/api/v4`, Bitbucket uses `https://api.bitbucket.org/2.0`.
  // With a single server on port P and GITX_API_BASE=`http://127.0.0.1:${P}`:
  // GitLab paths: /user, /merge_requests, /projects/...
  // Bitbucket paths: /user, /repositories/ws/r<i>/pullrequests, /pullrequests/..., /user/permissions/...
  await glSrv.close()
  await bbSrv.close()

  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname
    const isBb = p.startsWith('/repositories/') || p.startsWith('/pullrequests/') || p.startsWith('/user/permissions/') || rq.headers.authorization?.startsWith('Basic ')
    if (p === '/user') {
      if (isBb) {
        bbReqs++
        return send(200, { uuid: '{me-bb}', nickname: 'me', display_name: 'Me' })
      }
      glReqs++
      return send(200, { username: 'me' })
    }
    if (isBb) {
      bbReqs++
      if (/\/statuses$/.test(p)) return send(200, { values: [{ state: 'INPROGRESS' }] })
      const repoMatch = p.match(/^\/repositories\/(ws\/r\d+)\/pullrequests$/)
      if (repoMatch) {
        return send(200, {
          values: [1, 2].map((id) => ({
            id,
            title: `PR ${repoMatch[1]} #${id}`,
            state: 'OPEN',
            author: { uuid: '{ann}', nickname: 'ann', display_name: 'Ann' },
            reviewers: [{ uuid: '{me-bb}', nickname: 'me', display_name: 'Me' }],
            participants: [],
            source: { branch: { name: `f${id}` }, commit: { hash: `a${id}` } },
            destination: { branch: { name: 'main' }, repository: { full_name: repoMatch[1] } },
            links: { html: { href: `https://bitbucket.org/${repoMatch[1]}/pull-requests/${id}` } },
            created_on: '2026-12-01T10:00:00Z',
            updated_on: '2026-12-01T10:00:00Z',
            comment_count: 0,
            draft: false
          }))
        })
      }
      return send(200, { values: [] })
    }
    glReqs++
    if (/\/merge_requests$/.test(p)) {
      if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
      return send(200, [], { 'x-total': '0' })
    }
    send(200, [])
  })
  const glHost = `gitlab.example.test`
  const glRepo = makeRepo('43i-gl', `https://${glHost}/group/proj.git`, 'gitlab')
  // 30 Bitbucket repos with 1 PR each (perCycle ~62-70 -> planned interval ~6 min)
  const bbRepos = Array.from({ length: 30 }, (_, i) => makeRepo(`43i-bb-${i}`, `https://bitbucket.org/ws/r${i}.git`, 'bitbucket'))
  const workspaces = [
    { id: 'w-gl', kind: 'folder', name: 'gl', path: glRepo, hostId: 'local' },
    ...bbRepos.map((p, i) => ({ id: `w-bb-${i}`, kind: 'folder', name: `r${i}`, path: p, hostId: 'local' }))
  ]
  writeCreds([
    { origin: `https://${glHost}`, token: 'TOK_43I_GL' },
    { origin: 'https://bitbucket.org', token: 'TOK_43I_BB' }
  ])
  const cacheDir = newCacheDir('43i')
  const storage = new Map()

  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces,
    withStatusBar: true,
    inboxInterval: null,
    env: { GITX_API_KIND: undefined, GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
  })
  try {
    srv.resetCounts()
    for (let m = 0; m < 60; m++) {
      await w.mod._test.tick()
      t += 60_000
    }
    const glOpenCycles = srv.log.filter((x) => x.path === '/merge_requests' && x.query.includes('reviewer_username=') && x.query.includes('state=opened')).length
    const bbRepo0Cycles = srv.log.filter((x) => x.path === '/repositories/ws/r0/pullrequests').length
    assert(glOpenCycles >= 19, `expected GitLab refreshed >= 19 times in 1h, got ${glOpenCycles}`)
    assert(bbRepo0Cycles <= 11 && bbRepo0Cycles >= 1, `expected Bitbucket refreshed <= 11 times in 1h, got ${bbRepo0Cycles}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (j) a tab started the refresh
await check('4.3j a tab started the refresh', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('43j', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_43J' }])
  const cacheDir = newCacheDir('43j')
  const storage = new Map()
  const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]

  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces,
    withStatusBar: true,
    inboxInterval: 60_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    // Initial cold load: 2 items
    const init = await w.handlers['reviews.list']({ repo })
    assert(init.items.length === 2, 'initial 2 items')

    // Advance past interval, add a 3rd item on server, and hold server answers
    t += 61_000
    srv.state.extraItems = [{ n: 77, title: 'Refreshed MR 77', author: 'me', updated: '2026-12-01T14:00:00Z' }]
    srv.state.hold = true

    // Tab calls reviews.list -> returns cached 2 items immediately and starts refresh in flight
    const tabAns = await w.handlers['reviews.list']({ repo })
    assert(tabAns.items.length === 2 && tabAns.cache.fromCache === true, 'tab returns cached 2 items while refresh is in flight')

    // While tab's refresh is in flight, poll ticks (via reviewsListSettled)
    const { answer, settled } = await w.mod._test.reviewsListSettled(w.orca)
    assert(answer.items.length === 2, `poll immediate answer should have 2 cached items, got ${answer.items.length}`)
    let settledDone = false
    const sp = settled.then((r) => {
      settledDone = true
      return r
    })
    await new Promise((r) => setTimeout(r, 80))
    assert(!settledDone, 'poll settled must wait while tab-started refresh is still in flight')

    // Release server -> poll's settled resolves with the refreshed 3-item answer
    srv.releaseAll()
    const finalAns = await sp
    assert(finalAns.items.length === 3 && finalAns.items.some((x) => x.number === 77), `expected settled answer with 3 items including #77, got ${JSON.stringify(finalAns.items.map((x) => x.number))}`)
  } finally {
    srv.releaseAll()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// ==================== Task 4.4: Unchanged merge requests and the pipeline-state clock ====================

// (a) quiet cycle (gitlab: 20 MRs with passed pipelines -> 0 approvals, 0 single-MR, 0 permission requests)
await check('4.4a quiet cycle', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 20 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('44a', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_44A' }])
  const cacheDir = newCacheDir('44a')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 20, `expected 20 items, got ${r1.items.length}`)
    assert(r1.items.every((it) => it.ci === 'passed' && it.canMerge === true), 'initial items should have ci=passed and canMerge=true')

    srv.resetCounts()
    t += 181_000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
    await settled

    const approvals = srv.log.filter((x) => x.path.includes('/approvals'))
    const singleMr = srv.log.filter((x) => /\/merge_requests\/\d+$/.test(x.path))
    const perms = srv.log.filter((x) => /\/projects\/[^/]+$/.test(x.path) || x.path.includes('/protected_branches'))
    assert(approvals.length === 0, `expected 0 /approvals requests, got ${approvals.length}`)
    assert(singleMr.length === 0, `expected 0 single-MR requests, got ${singleMr.length}`)
    assert(perms.length === 0, `expected 0 permission requests, got ${perms.length}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (b) one changed (gitlab: one MR gets new updated_at -> approvals requested for that one only)
await check('4.4b one changed', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 20 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('44b', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_44B' }])
  srv.state.customItems = Array.from({ length: 20 }, (_, i) => ({
    n: i + 1,
    title: `MR ${i + 1}`,
    author: i < 3 ? 'me' : 'ann',
    updated: '2026-12-01T10:00:00Z',
    sha: `sha${i + 1}`,
    host
  }))
  const cacheDir = newCacheDir('44b')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers['reviews.list']({ repo })
    srv.resetCounts()

    // Update only MR #7's updated_at and approve it on server
    srv.state.customItems[6].updated = '2026-12-01T11:00:00Z'
    srv.state.approvedIds.add(7)

    t += 181_000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
    await settled

    const approvals = srv.log.filter((x) => x.path.includes('/approvals'))
    assert(approvals.length === 1 && approvals[0].path.endsWith('/merge_requests/7/approvals'), `expected approvals only for MR 7, got ${JSON.stringify(approvals.map((x) => x.path))}`)
    const r2 = await w.handlers['reviews.list']({ repo })
    const mr7 = r2.items.find((x) => x.number === 7)
    assert(mr7?.myApproved === true && mr7?.approvedCount === 1, `expected MR 7 to show new approval, got ${JSON.stringify(mr7)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (c) running then passed (gitlab: running pipeline, unchanged updated_at -> becomes passed on next refresh)
await check('4.4c running then passed', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('44c', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_44C' }])
  srv.state.ciById = new Map([[1, 'running'], [2, 'success']])
  const cacheDir = newCacheDir('44c')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.find((x) => x.number === 1)?.ci === 'running', 'MR 1 should start running')
    assert(r1.items.find((x) => x.number === 2)?.ci === 'passed', 'MR 2 should start passed')

    srv.resetCounts()
    const finIso = '2026-12-01T10:02:30Z'
    srv.state.ciById.set(1, 'success')
    srv.state.ciFinishedById = new Map([[1, finIso]])

    t += 181_000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
    const after = await settled
    const mr1 = after.items.find((x) => x.number === 1)
    assert(mr1?.ci === 'passed', `expected MR 1 ci=passed, got ${mr1?.ci}`)
    assert(mr1?.ciFinishedAt === Date.parse(finIso), `expected ciFinishedAt=${Date.parse(finIso)}, got ${mr1?.ciFinishedAt}`)
    const singleMr = srv.log.filter((x) => /\/merge_requests\/\d+$/.test(x.path))
    assert(singleMr.length === 1 && singleMr[0].path.endsWith('/merge_requests/1'), `expected single-MR request only for running MR 1, got ${JSON.stringify(singleMr.map((x) => x.path))}`)
    assert(srv.log.filter((x) => x.path.includes('/approvals')).length === 0, 'unchanged updated_at should not re-ask approvals')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (d) finished and quiet + (e) fifteen minutes (gitlab)
await check('4.4d/e finished and quiet, then fifteen minutes', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('44de', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_44DE' }])
  const cacheDir = newCacheDir('44de')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers['reviews.list']({ repo })

    // 4.4d: 3 simulated minutes later, same head, passed -> 0 pipeline state requests
    srv.resetCounts()
    t += 181_000
    const s1 = await w.mod._test.reviewsListSettled(w.orca, repo)
    await s1.settled
    const ciAt3m = srv.log.filter((x) => /\/merge_requests\/\d+$/.test(x.path))
    assert(ciAt3m.length === 0, `4.4d expected 0 CI requests at 3 min, got ${ciAt3m.length}`)

    // 4.4e: 15 minutes after initial fetch -> 1 pipeline state request per item
    srv.resetCounts()
    t = T0 + 15 * 60_000 + 1000
    const s2 = await w.mod._test.reviewsListSettled(w.orca, repo)
    await s2.settled
    const ciAt15m = srv.log.filter((x) => /\/merge_requests\/\d+$/.test(x.path))
    assert(ciAt15m.length === 2, `4.4e expected 2 CI requests (1 per item) at 15 min, got ${ciAt15m.length}`)
    assert(srv.log.filter((x) => x.path.includes('/approvals')).length === 0, '4.4e expected 0 approvals requests at 15 min')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (f) new head (gitlab: head commit changes with finished pipeline and same updated_at -> CI requested at next refresh)
await check('4.4f new head', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('44f', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_44F' }])
  srv.state.customItems = [
    { n: 1, title: 'MR 1', author: 'me', updated: '2026-12-01T10:00:00Z', sha: 'head-old-1', host },
    { n: 2, title: 'MR 2', author: 'ann', updated: '2026-12-01T10:00:00Z', sha: 'head-old-2', host }
  ]
  srv.state.ciById = new Map([[1, 'success'], [2, 'success']])
  const cacheDir = newCacheDir('44f')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers['reviews.list']({ repo })
    srv.resetCounts()

    // Change head commit of MR 1 only, keeping updated_at identical; its new pipeline failed
    srv.state.customItems[0].sha = 'head-new-1'
    srv.state.ciById.set(1, 'failed')

    t += 181_000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
    const after = await settled
    const ciReqs = srv.log.filter((x) => /\/merge_requests\/\d+$/.test(x.path))
    assert(ciReqs.length === 1 && ciReqs[0].path.endsWith('/merge_requests/1'), `expected CI request only for MR 1, got ${JSON.stringify(ciReqs.map((x) => x.path))}`)
    assert(after.items.find((x) => x.number === 1)?.ci === 'failed', `expected MR 1 ci=failed after new head`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (g) github, no head in the list
await check('4.4g github, no head in the list', async () => {
  let t = T0
  const srv = createForgeServer('github', { items: 2 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('github', srv)
  const repo = makeRepo('44g', remoteUrl, 'github')
  writeCreds([{ origin, token: 'TOK_44G' }])
  srv.state.customItems = [
    { n: 1, title: 'PR 1', author: 'me', updated: '2026-12-01T10:00:00Z', sha: 'ghsha1', host },
    { n: 2, title: 'PR 2', author: 'ann', updated: '2026-12-01T10:00:00Z', sha: 'ghsha2', host }
  ]
  const cacheDir = newCacheDir('44g')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers['reviews.list']({ repo })

    // Unchanged updated -> 0 checks requests
    srv.resetCounts()
    t += 181_000
    const s1 = await w.mod._test.reviewsListSettled(w.orca, repo)
    await s1.settled
    assert(srv.log.filter((x) => x.path.includes('/check-runs')).length === 0, 'unchanged updated must not re-ask GitHub checks')

    // PR 1 gets a new updated value -> PR 1 checks requested again, PR 2 not
    srv.resetCounts()
    srv.state.customItems[0].updated = '2026-12-01T10:05:00Z'
    srv.state.ciBySha = new Map([['ghsha1', { status: 'completed', conclusion: 'failure' }]])
    t += 181_000
    const s2 = await w.mod._test.reviewsListSettled(w.orca, repo)
    const after = await s2.settled
    const checks = srv.log.filter((x) => x.path.includes('/check-runs'))
    assert(checks.length === 1 && checks[0].path.includes('/ghsha1/'), `expected check-runs only for PR 1, got ${JSON.stringify(checks.map((x) => x.path))}`)
    assert(after.items.find((x) => x.number === 1)?.ci === 'failed', `expected PR 1 ci=failed after updated change`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (h) quiet cycle and one changed for github and bitbucket
await check('4.4h github quiet cycle and one changed', async () => {
  let t = T0
  const srv = createForgeServer('github', { items: 5 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('github', srv)
  const repo = makeRepo('44h-gh', remoteUrl, 'github')
  writeCreds([{ origin, token: 'TOK_44H_GH' }])
  srv.state.customItems = Array.from({ length: 5 }, (_, i) => ({
    n: i + 1,
    title: `PR ${i + 1}`,
    author: i === 0 ? 'me' : 'ann',
    updated: '2026-12-01T10:00:00Z',
    sha: `ghh${i + 1}`,
    host
  }))
  const cacheDir = newCacheDir('44h-gh')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers['reviews.list']({ repo })

    // Quiet cycle: 0 per-item pulls, reviews, check-runs, status, repo perm requests
    srv.resetCounts()
    t += 181_000
    const s1 = await w.mod._test.reviewsListSettled(w.orca, repo)
    await s1.settled
    const perItem = srv.log.filter((x) => /^\/repos\//.test(x.path))
    assert(perItem.length === 0, `expected 0 /repos/* requests on quiet cycle, got ${JSON.stringify(perItem.map((x) => x.path))}`)

    // One changed (PR #3)
    srv.resetCounts()
    srv.state.customItems[2].updated = '2026-12-01T11:00:00Z'
    srv.state.approvedIds.add(3)
    t += 181_000
    const s2 = await w.mod._test.reviewsListSettled(w.orca, repo)
    const after = await s2.settled
    const reviewsReqs = srv.log.filter((x) => /\/reviews$/.test(x.path))
    assert(reviewsReqs.length === 1 && reviewsReqs[0].path.endsWith('/pulls/3/reviews'), `expected reviews only for PR 3, got ${JSON.stringify(reviewsReqs.map((x) => x.path))}`)
    assert(after.items.find((x) => x.number === 3)?.myApproved === true, 'PR 3 should show new approval')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

await check('4.4h bitbucket quiet cycle and one changed', async () => {
  let t = T0
  const srv = createForgeServer('bitbucket', { items: 5 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
  const repo = makeRepo('44h-bb', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_44H_BB' }])
  srv.state.customItems = Array.from({ length: 5 }, (_, i) => ({
    n: i + 1,
    title: `BB PR ${i + 1}`,
    author: i === 0 ? 'me' : 'ann',
    updated: '2026-12-01T10:00:00Z',
    sha: `bbsha${i + 1}`,
    host
  }))
  const cacheDir = newCacheDir('44h-bb')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers['reviews.list']({ repo })

    // Quiet cycle: 0 statuses, 0 permissions requests
    srv.resetCounts()
    t += 181_000
    const s1 = await w.mod._test.reviewsListSettled(w.orca, repo)
    await s1.settled
    assert(srv.log.filter((x) => x.path.includes('/statuses')).length === 0, 'expected 0 Bitbucket statuses on quiet cycle')
    assert(srv.log.filter((x) => x.path.includes('/permissions')).length === 0, 'expected 0 Bitbucket permissions on quiet cycle')

    // One changed head (PR #2) -> statuses requested only for PR #2
    srv.resetCounts()
    srv.state.customItems[1].sha = 'bbsha2-new'
    srv.state.ciById = new Map([[2, 'FAILED']])
    t += 181_000
    const s2 = await w.mod._test.reviewsListSettled(w.orca, repo)
    const after = await s2.settled
    const stReqs = srv.log.filter((x) => x.path.includes('/statuses'))
    assert(stReqs.length === 1 && stReqs[0].path.includes('/pullrequests/2/statuses'), `expected statuses only for PR 2, got ${JSON.stringify(stReqs.map((x) => x.path))}`)
    assert(after.items.find((x) => x.number === 2)?.ci === 'failed', 'PR 2 should show ci=failed')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (i) more than 40: 45 open items in 3 projects -> first 40 get CI/approvals, all 45 carry canMerge, 3 perm loads first time, 0 next
await check('4.4i more than 40', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 0 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('44i', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_44I' }])
  srv.state.customItems = Array.from({ length: 45 }, (_, i) => {
    const projIdx = (i % 3) + 1
    return {
      n: i + 1,
      projectId: 100 + projIdx,
      repo: `group/p${projIdx}`,
      title: `MR ${i + 1}`,
      author: 'me',
      // distinct timestamps so sort order is deterministic: 1..40 newest, 41..45 oldest
      updated: new Date(Date.parse('2026-12-01T12:00:00Z') - i * 1000).toISOString(),
      sha: `s44i-${i + 1}`,
      host
    }
  })
  const cacheDir = newCacheDir('44i')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 45, `expected 45 items, got ${r1.items.length}`)
    assert(r1.items.every((it) => it.canMerge === true), 'all 45 items must carry canMerge=true')
    const app1 = srv.log.filter((x) => x.path.includes('/approvals'))
    const ci1 = srv.log.filter((x) => /\/merge_requests\/\d+$/.test(x.path))
    const permProj1 = srv.log.filter((x) => /^\/api\/v4\/projects\/\d+$/.test(x.path))
    assert(app1.length === 40, `expected 40 approvals requests on first load, got ${app1.length}`)
    assert(ci1.length === 40, `expected 40 CI requests on first load, got ${ci1.length}`)
    assert(permProj1.length === 3, `expected 3 project permission requests on first load, got ${permProj1.length}`)
    for (let n = 41; n <= 45; n++) {
      assert(!app1.some((x) => x.path.endsWith(`/merge_requests/${n}/approvals`)), `MR ${n} (past 40) must not get approvals request`)
      assert(!ci1.some((x) => x.path.endsWith(`/merge_requests/${n}`)), `MR ${n} (past 40) must not get CI request`)
    }

    srv.resetCounts()
    t += 181_000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
    await settled
    const permProj2 = srv.log.filter((x) => /^\/api\/v4\/projects\/\d+$/.test(x.path) || x.path.includes('/protected_branches'))
    assert(permProj2.length === 0, `expected 0 permission requests on next refresh, got ${permProj2.length}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (k) between cycles: five reviews.list calls between two refreshes send no request for an item with a running pipeline
await check('4.4k between cycles', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('44k', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_44K' }])
  srv.state.ciById = new Map([[1, 'running'], [2, 'success']])
  const cacheDir = newCacheDir('44k')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.find((x) => x.number === 1)?.ci === 'running', 'MR 1 should be running')

    srv.resetCounts()
    for (let k = 0; k < 5; k++) {
      t += 10_000
      const rk = await w.handlers['reviews.list']({ repo })
      assert(rk.cache.fromCache === true, `call ${k + 1} should be fromCache`)
      assert(rk.items.find((x) => x.number === 1)?.ci === 'running', 'MR 1 should keep ci=running')
    }
    assert(srv.requests === 0, `expected 0 requests across 5 between-cycle calls, got ${srv.requests}: ${JSON.stringify(srv.log.map((x) => x.path))}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (j) after a restart: hold every answer; reviews.list answers at once and items carry approvals and ci they had
await check('4.4j after a restart', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('44j', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_44J' }])
  srv.state.approvedIds.add(1)
  srv.state.ciById = new Map([[1, 'failed'], [2, 'success']])
  srv.state.ciFinishedById = new Map([[1, '2026-12-01T09:55:00Z']])
  const cacheDir = newCacheDir('44j')
  const storage = new Map()

  const w1 = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w1.handlers['reviews.list']({ repo })
    assert(r1.items.find((x) => x.number === 1)?.myApproved === true, 'initial MR 1 approved')
    assert(r1.items.find((x) => x.number === 1)?.ci === 'failed', 'initial MR 1 ci=failed')
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Restart with every server answer held
  srv.state.hold = true
  const w2 = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const startMs = Date.now()
    const r2 = await w2.handlers['reviews.list']({ repo })
    const elapsed = Date.now() - startMs
    assert(elapsed < 500, `restart reviews.list must answer at once, took ${elapsed}ms`)
    assert(r2.cache.fromCache === true, 'expected fromCache=true after restart')
    const mr1 = r2.items.find((x) => x.number === 1)
    const mr2 = r2.items.find((x) => x.number === 2)
    assert(mr1?.myApproved === true && mr1?.approvedCount === 1, `MR 1 lost approvals after restart: ${JSON.stringify(mr1)}`)
    assert(mr1?.ci === 'failed', `MR 1 lost ci after restart: ${JSON.stringify(mr1)}`)
    assert(mr1?.ciFinishedAt === Date.parse('2026-12-01T09:55:00Z'), `MR 1 lost ciFinishedAt after restart: ${mr1?.ciFinishedAt}`)
    assert(mr1?.canMerge === true, `MR 1 lost canMerge after restart: ${mr1?.canMerge}`)
    assert(mr2?.ci === 'passed', `MR 2 lost ci after restart: ${JSON.stringify(mr2)}`)
  } finally {
    srv.releaseAll()
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// ==================== Task 4.5: GitHub "not modified" for the inbox ====================

// (a) nothing changed: pull, reviews, check-runs carry If-None-Match, get 304; search has no If-None-Match; cache.at moves, no reviews.changed posted
await check('4.5a nothing changed', async () => {
  let t = T0
  let prUpdated = '2026-12-01T10:00:00Z'
  const etags = {
    pull: 'W/"pull-v1"',
    reviews: 'W/"reviews-v1"',
    checkRuns: 'W/"checks-v1"'
  }
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname
    const inm = rq.headers['if-none-match']
    const sendEtag = (tag, body) => {
      if (inm && inm === tag) {
        rs.writeHead(304, { ETag: tag })
        rs.end()
        return
      }
      send(200, body, { ETag: tag })
    }
    if (p === '/user') return send(200, { login: 'me' })
    if (p === '/search/issues') {
      const q = u.searchParams.get('q') || ''
      if (/is:merged/.test(q)) return send(200, { items: [] }, { ETag: 'W/"search-merged-v1"' })
      return send(
        200,
        {
          items: [
            {
              html_url: 'https://github.com/o/r/pull/1',
              number: 1,
              title: 'PR 1',
              repository_url: 'https://api.github.com/repos/o/r',
              user: { login: 'me' },
              updated_at: prUpdated,
              state: 'open',
              draft: false,
              labels: [],
              comments: 0,
              assignees: []
            }
          ]
        },
        { ETag: 'W/"search-v1"' }
      )
    }
    if (p === '/repos/o/r/pulls/1') return sendEtag(etags.pull, { number: 1, head: { sha: 'sha1' }, state: 'open' })
    if (p === '/repos/o/r/pulls/1/reviews') return sendEtag(etags.reviews, [{ user: { login: 'me' }, state: 'APPROVED' }])
    if (p === '/repos/o/r/commits/sha1/check-runs') return sendEtag(etags.checkRuns, { check_runs: [{ status: 'completed', conclusion: 'success', completed_at: '2026-12-01T09:50:00Z' }] })
    if (p === '/repos/o/r/commits/sha1/status') return send(200, { statuses: [] })
    if (p === '/repos/o/r') return send(200, { permissions: { push: true } })
    send(200, [])
  })
  const repo = makeRepo('45a', 'https://github.com/o/r.git', 'github')
  writeCreds([{ origin: 'https://github.com', token: 'TOK_45A' }])
  const cacheDir = newCacheDir('45a')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 1 && r1.items[0].ci === 'passed' && r1.items[0].myApproved === true, 'initial load populated PR 1')
    // Refresh the list at 12m so its copy is within 2x the 3m interval when the 15m CI recheck runs
    t += 12 * 60_000 + 1000
    const mid = await w.mod._test.reviewsListSettled(w.orca, repo)
    const rMid = await mid.settled
    const at1 = rMid.cache.at
    // Flush the 100ms debounce timer before counting ordinary 304 refresh posts
    await new Promise((r) => setTimeout(r, 150))
    const postsBefore = w.posts.filter((p) => p.name === 'reviews.changed').length

    // Advance 3 minutes (past 15 minutes since initial CI check, within 2x interval) so CI (pull + check-runs) is rechecked while updated_at is unchanged
    srv.resetCounts()
    t += 3 * 60_000 + 1000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
    const r2 = await settled
    await new Promise((r) => setTimeout(r, 150))

    // Search must NOT carry If-None-Match (live check 3: search has no etag)
    const searchReqs = srv.log.filter((x) => x.path === '/search/issues')
    assert(searchReqs.length > 0 && searchReqs.every((x) => x.headers && !x.headers['if-none-match']), 'search requests must record headers and not send If-None-Match')

    // pull and check-runs MUST carry If-None-Match matching stored ETags
    const pullReqs = srv.log.filter((x) => x.path === '/repos/o/r/pulls/1')
    const crReqs = srv.log.filter((x) => x.path === '/repos/o/r/commits/sha1/check-runs')
    assert(pullReqs.length === 1 && pullReqs[0].headers['if-none-match'] === etags.pull, `expected pull If-None-Match=${etags.pull}, got ${JSON.stringify(pullReqs.map((x) => x.headers['if-none-match']))}`)
    assert(crReqs.length === 1 && crReqs[0].headers['if-none-match'] === etags.checkRuns, `expected check-runs If-None-Match=${etags.checkRuns}, got ${JSON.stringify(crReqs.map((x) => x.headers['if-none-match']))}`)

    assert(r2.items.length === 1 && r2.items[0].ci === 'passed' && r2.items[0].myApproved === true, '304 kept same item data')
    assert(r2.cache.at > at1, `expected cache.at to move (${r2.cache.at} > ${at1})`)
    const postsAfter = w.posts.filter((p) => p.name === 'reviews.changed').length
    assert(postsAfter === postsBefore, `expected no reviews.changed posted on 304, got ${postsAfter - postsBefore}`)

    // Also verify reviews endpoint sends If-None-Match and reuses body on 304 when updated_at bumps
    srv.resetCounts()
    prUpdated = '2026-12-01T10:30:00Z'
    t += 181_000
    const s3 = await w.mod._test.reviewsListSettled(w.orca, repo)
    const r3 = await s3.settled
    const revReqs = srv.log.filter((x) => x.path === '/repos/o/r/pulls/1/reviews')
    assert(revReqs.length === 1 && revReqs[0].headers['if-none-match'] === etags.reviews, `expected reviews If-None-Match=${etags.reviews}, got ${JSON.stringify(revReqs.map((x) => x.headers['if-none-match']))}`)
    assert(r3.items[0].myApproved === true, '304 on reviews kept myApproved=true')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (b) changed: 200 with a new tag shows new data and sends the new tag next time
await check('4.5b changed', async () => {
  let t = T0
  let prUpdated = '2026-12-01T10:00:00Z'
  let checksTag = 'W/"checks-v1"'
  let checksConclusion = 'success'
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname
    const inm = rq.headers['if-none-match']
    if (p === '/user') return send(200, { login: 'me' })
    if (p === '/search/issues') {
      const q = u.searchParams.get('q') || ''
      if (/is:merged/.test(q)) return send(200, { items: [] }, { ETag: 'W/"search-merged-v1"' })
      return send(
        200,
        {
          items: [
            {
              html_url: 'https://github.com/o/r/pull/1',
              number: 1,
              title: 'PR 1',
              repository_url: 'https://api.github.com/repos/o/r',
              user: { login: 'me' },
              updated_at: prUpdated,
              state: 'open',
              draft: false,
              labels: [],
              comments: 0,
              assignees: []
            }
          ]
        },
        { ETag: 'W/"search-v1"' }
      )
    }
    if (p === '/repos/o/r/pulls/1') {
      if (inm === 'W/"pull-v1"') { rs.writeHead(304, { ETag: 'W/"pull-v1"' }); return rs.end() }
      return send(200, { number: 1, head: { sha: 'sha1' }, state: 'open' }, { ETag: 'W/"pull-v1"' })
    }
    if (p === '/repos/o/r/pulls/1/reviews') return send(200, [], { ETag: 'W/"rev-v1"' })
    if (p === '/repos/o/r/commits/sha1/check-runs') {
      if (inm === checksTag) { rs.writeHead(304, { ETag: checksTag }); return rs.end() }
      return send(200, { check_runs: [{ status: 'completed', conclusion: checksConclusion }] }, { ETag: checksTag })
    }
    if (p === '/repos/o/r/commits/sha1/status') return send(200, { statuses: [] })
    if (p === '/repos/o/r') return send(200, { permissions: { push: true } })
    send(200, [])
  })
  const repo = makeRepo('45b', 'https://github.com/o/r.git', 'github')
  writeCreds([{ origin: 'https://github.com', token: 'TOK_45B' }])
  const cacheDir = newCacheDir('45b')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items[0].ci === 'passed', 'initial ci=passed')

    // Change check-runs response + ETag, advance 15m -> gets 200 with new ETag and new data
    checksTag = 'W/"checks-v2"'
    checksConclusion = 'failure'
    srv.resetCounts()
    t += 15 * 60_000 + 1000
    const s2 = await w.mod._test.reviewsListSettled(w.orca, repo)
    const r2 = await s2.settled
    assert(r2.items[0].ci === 'failed', `expected ci=failed after 200 with new tag, got ${r2.items[0].ci}`)
    const cr2 = srv.log.filter((x) => x.path.endsWith('/check-runs'))
    assert(cr2.length === 1 && cr2[0].headers['if-none-match'] === 'W/"checks-v1"', 'second request sent v1 tag')

    // Next check (another 15m) sends the NEW tag v2 and gets 304
    srv.resetCounts()
    t += 15 * 60_000 + 1000
    const s3 = await w.mod._test.reviewsListSettled(w.orca, repo)
    const r3 = await s3.settled
    const cr3 = srv.log.filter((x) => x.path.endsWith('/check-runs'))
    assert(cr3.length === 1 && cr3[0].headers['if-none-match'] === 'W/"checks-v2"', `expected v2 tag sent next time, got ${JSON.stringify(cr3.map((x) => x.headers['if-none-match']))}`)
    assert(r3.items[0].ci === 'failed', '304 kept failed state')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (c) command-line sign-in: through fake gh without If-None-Match; reload and quiet cycle still pass
await check('4.5c command-line sign-in', async () => {
  let t = T0
  const srv = createForgeServer('github', { items: 3 })
  srv.state.sendEtags = true
  await srv.listen()
  const repo = makeRepo('45c', 'https://github.com/o/r.git', 'github')
  writeCreds() // no saved Git login
  const cacheDir = newCacheDir('45c')
  const storage = new Map()
  const cliEnv = {
    GIT_CONTROL_GH_BIN: FAKE_CLI,
    FAKE_FORGE_KIND: 'github',
    FAKE_FORGE_URL: `http://127.0.0.1:${srv.port}`,
    FAKE_FORGE_CLI_USER: 'me'
  }
  const w1 = await startWorker({ storage, cacheDir, clock: () => t, inboxInterval: 180_000, env: cliEnv })
  try {
    const r1 = await w1.handlers['reviews.list']({ repo })
    assert(r1.items.length === 3, `expected 3 items via CLI, got ${r1.items.length}`)

    // Quiet cycle via CLI: 0 per-item /reviews or /pulls requests, real search requests recorded with headers and no If-None-Match
    srv.resetCounts()
    t += 181_000
    const { settled } = await w1.mod._test.reviewsListSettled(w1.orca, repo)
    await settled
    assert(srv.log.length > 0, `expected real CLI requests on quiet cycle, got ${srv.log.length}`)
    assert(srv.log.every((x) => x.headers && typeof x.headers === 'object' && !x.headers['if-none-match']), `CLI requests must record headers and carry no If-None-Match: ${JSON.stringify(srv.log.map((x) => x.headers))}`)
    const perItem = srv.log.filter((x) => /^\/repos\//.test(x.path))
    assert(perItem.length === 0, `expected 0 per-item requests on CLI quiet cycle, got ${perItem.length}`)

    // Updated PR via CLI: triggers real per-item gh api calls (/reviews, /pulls) and none may carry If-None-Match
    srv.resetCounts()
    srv.state.customItems = [
      { n: 1, title: 'Item 1', author: 'me', updated: '2026-12-01T11:00:00Z', host: 'github.com' },
      { n: 2, title: 'Item 2', author: 'me', updated: '2026-12-01T10:00:00Z', host: 'github.com' },
      { n: 3, title: 'Item 3', author: 'me', updated: '2026-12-01T10:00:00Z', host: 'github.com' }
    ]
    t += 181_000
    const s2 = await w1.mod._test.reviewsListSettled(w1.orca, repo)
    await s2.settled
    const revAndPull = srv.log.filter((x) => /\/repos\/o\/r\/pulls\/1(\/reviews)?$/.test(x.path))
    assert(revAndPull.length > 0, `expected real per-item CLI requests when updated_at moved, got ${JSON.stringify(srv.log.map((x) => x.path))}`)
    assert(srv.log.every((x) => x.headers && typeof x.headers === 'object' && !x.headers['if-none-match']), `CLI per-item requests must carry no If-None-Match: ${JSON.stringify(revAndPull.map((x) => x.headers))}`)
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Reload after restart with server held -> answers at once from cache
  srv.state.hold = true
  const w2 = await startWorker({ storage, cacheDir, clock: () => t, inboxInterval: 180_000, env: cliEnv })
  try {
    const startMs = Date.now()
    const r2 = await w2.handlers['reviews.list']({ repo })
    assert(Date.now() - startMs < 500, 'CLI reload should answer from cache at once')
    assert(r2.cache.fromCache === true && r2.items.length === 3, 'CLI reload returned 3 cached items')
  } finally {
    srv.releaseAll()
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// (d) a 304 without a stored body (the entry was pruned) is sent again without the header and succeeds
await check('4.5d a 304 without a stored body', async () => {
  let t = T0
  let holdSecond = false
  let releaseSecond = null
  const srv = await startServer((rq, rs, u, send) => {
    const inm = rq.headers['if-none-match']
    if (u.pathname === '/repos/o/r/actions/runs') {
      if (inm === 'W/"runs-v1"') {
        const reply = () => {
          rs.writeHead(304, { ETag: 'W/"runs-v1"' })
          rs.end()
        }
        if (holdSecond) {
          holdSecond = false
          releaseSecond = reply
          return
        }
        return reply()
      }
      return send(200, { workflow_runs: [{ id: 99, status: 'completed' }] }, { ETag: 'W/"runs-v1"' })
    }
    send(200, {})
  })
  writeCreds([{ origin: 'https://github.com', token: 'TOK_45D' }])
  const cacheDir = newCacheDir('45d')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
  })
  try {
    const where = { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: 'o/r' }
    const ctx = await w.mod._test.ctxFor(where, null, 'git')
    const etagKey = 'github:runs:o/r'
    // First call stores etag + body
    const d1 = await w.mod._test.forgeApi(where, 'GET', '/repos/o/r/actions/runs', { ctx, etagKey })
    assert(d1?.workflow_runs?.[0]?.id === 99, 'first call returned body')

    // Second call sends If-None-Match; while in flight, prune/delete the etag entry from cache; server answers 304
    srv.resetCounts()
    holdSecond = true
    const p2 = w.mod._test.forgeApi(where, 'GET', '/repos/o/r/actions/runs', { ctx, etagKey })
    await new Promise((r) => setTimeout(r, 40))
    const ek = JSON.stringify([ctx.exec, ctx.host, ctx.who, 'etag', etagKey])
    w.mod._test.cache.delete(ek)
    assert(releaseSecond, 'second request should be held in flight')
    releaseSecond()
    const d2 = await p2
    assert(d2?.workflow_runs?.[0]?.id === 99, `expected retry without header to succeed, got ${JSON.stringify(d2)}`)
    assert(srv.log.length === 2, `expected 2 requests (304 then retry without header), got ${srv.log.length}`)
    assert(srv.log[0].headers['if-none-match'] === 'W/"runs-v1"', 'first attempt sent If-None-Match')
    assert(!srv.log[1].headers['if-none-match'], 'retry after pruned 304 must omit If-None-Match')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (e) a 304 keeps a hold off (counts as success for the budget, resetting unnamed-hold doubling)
await check('4.5e a 304 keeps a hold off', async () => {
  let t = T0
  let mode = 'ok' // 'ok' | 'limit'
  let saw304 = false
  const srv = await startServer((rq, rs, u, send) => {
    if (mode === 'limit') {
      return send(403, { message: 'You have exceeded a secondary rate limit' })
    }
    if (rq.headers['if-none-match'] === 'W/"pull-e1"') {
      saw304 = true
      rs.writeHead(304, { ETag: 'W/"pull-e1"' })
      rs.end()
      return
    }
    send(200, { number: 1, head: { sha: 's1' } }, { ETag: 'W/"pull-e1"' })
  })
  writeCreds([{ origin: 'https://github.com', token: 'TOK_45E' }])
  const cacheDir = newCacheDir('45e')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
  })
  try {
    const where = { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: 'o/r' }
    const ctx = await w.mod._test.ctxFor(where, null, 'git')
    const etagKey = 'github:pull:o/r#1'

    // Prime ETag
    await w.mod._test.forgeApi(where, 'GET', '/repos/o/r/pulls/1', { ctx, etagKey })

    // First unnamed limit -> 60s hold
    mode = 'limit'
    let err1 = null
    await w.mod._test.forgeApi(where, 'GET', '/repos/o/r/pulls/1', { ctx, etagKey }).catch((e) => (err1 = e))
    assert(err1 && err1.resetAt === t + 60_000, `expected first unnamed hold of 60s, got ${err1?.resetAt && err1.resetAt - t}`)

    // Advance past 60s, server answers 304 -> counts as success (resets doubling)
    t += 61_000
    mode = 'ok'
    const res304 = await w.mod._test.forgeApi(where, 'GET', '/repos/o/r/pulls/1', { ctx, etagKey })
    assert(saw304, 'expected server to answer 304 for conditional request')
    assert(res304?.number === 1, '304 returned stored body')

    // Another unnamed limit -> should be 60s again (not doubled to 120s)
    mode = 'limit'
    let err2 = null
    await w.mod._test.forgeApi(where, 'GET', '/repos/o/r/pulls/1', { ctx, etagKey }).catch((e) => (err2 = e))
    assert(err2 && err2.resetAt === t + 60_000, `expected 60s hold after 304 reset doubling, got ${err2?.resetAt && err2.resetAt - t}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// ==================== Task 4.8: Refresh asks the service, and says when it cannot ====================

// (a) fresh copy (gitlab, github): refreshed 5s ago -> fresh: true sends every list request again, cache.fromCache === false
for (const kind of ['gitlab', 'github']) {
  await check(`4.8a fresh copy (${kind})`, async () => {
    let t = T0
    const srv = createForgeServer(kind, { items: 3 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`48a-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_48A_${kind}` }])
    const cacheDir = newCacheDir(`48a-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      inboxInterval: 180_000,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 3, 'initial load returned 3 items')

      srv.resetCounts()
      t += 5000 // only 5 simulated seconds later (far below 3-minute interval)
      const r2 = await w.handlers['reviews.list']({ repo, fresh: true })
      assert(r2.cache.fromCache === false, `expected cache.fromCache=false on fresh: true, got ${JSON.stringify(r2.cache)}`)
      assert(r2.items.length === 3, 'fresh load returned 3 items')
      if (kind === 'gitlab') {
        const listReqs = srv.log.filter((x) => x.path.endsWith('/merge_requests'))
        assert(listReqs.length >= 4, `expected GitLab list requests sent again, got ${listReqs.length}`)
      } else {
        const searchReqs = srv.log.filter((x) => x.path === '/search/issues')
        assert(searchReqs.length >= 4, `expected all GitHub search requests sent again, got ${searchReqs.length}`)
      }
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (b) during a hold: fresh: true sends nothing, resolves with cached items and cache.at unchanged, holds populated
await check('4.8b during a hold', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 3 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('48b', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_48B' }])
  const cacheDir = newCacheDir('48b')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 3, 'initial load has 3 items')
    const at1 = r1.cache.at

    // Start a hold for this host (ends at t + 60_000)
    const holdEnd = w.mod._test.budget.noteLimit(host, { until: t + 60_000, scope: 'host' })
    srv.resetCounts()
    t += 5000

    const r2 = await w.handlers['reviews.list']({ repo, fresh: true })
    assert(srv.requests === 0, `expected 0 requests during active hold, got ${srv.requests}`)
    assert(r2.items.length === 3, `expected 3 cached items kept during hold, got ${r2.items.length}`)
    assert(r2.cache.at === at1, `expected cache.at unchanged (${at1}), got ${r2.cache.at}`)
    assert(r2.cache.failed === false, `expected cache.failed unchanged (false) during hold, got ${r2.cache.failed}`)
    assert(r2.cache.fromCache === true, `expected fromCache=true during hold, got ${r2.cache.fromCache}`)
    assert(
      Array.isArray(r2.holds) && r2.holds.length === 1 && r2.holds[0].host === host && r2.holds[0].until === holdEnd,
      `expected holds with host=${host} until=${holdEnd}, got ${JSON.stringify(r2.holds)}`
    )
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (c) hold start and end are posted: limit answer posts reviews.changed once; when hold passes, once more
await check('4.8c hold start and end are posted', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('48c', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_48C' }])
  const cacheDir = newCacheDir('48c')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers['reviews.list']({ repo })
    await new Promise((r) => setTimeout(r, 150)) // flush cold-load debounce
    const postsBefore = w.posts.filter((p) => p.name === 'reviews.changed').length

    // Trigger a limit answer (429 with retry-after: 45s) on a forced refresh
    srv.state.limitList = true
    await w.handlers['reviews.list']({ repo, fresh: true })
    await new Promise((r) => setTimeout(r, 150))
    const postsAfterStart = w.posts.filter((p) => p.name === 'reviews.changed').length
    assert(postsAfterStart - postsBefore === 1, `expected reviews.changed posted once on hold start, got ${postsAfterStart - postsBefore}`)

    // Hold time passes -> budget._tick() ends hold -> reviews.changed posted once more
    t += 46_000
    w.mod._test.budget._tick()
    await new Promise((r) => setTimeout(r, 150))
    const postsAfterEnd = w.posts.filter((p) => p.name === 'reviews.changed').length
    assert(postsAfterEnd - postsAfterStart === 1, `expected reviews.changed posted once more on hold end, got ${postsAfterEnd - postsAfterStart}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (d) fresh is not counted as background: Bitbucket fresh: true sent after 700 background requests AND while a background refresh is queued
await check('4.8d fresh is not counted as background', async () => {
  let t = T0
  const srv = createForgeServer('bitbucket', { items: 2 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
  const repo = makeRepo('48d', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_48D' }])
  const cacheDir = newCacheDir('48d')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 2, 'initial load has 2 items')

    // Fill 699 background requests (1 left in the rolling hour so a due background refresh enters budget's queue)
    const who = `local|${host}`
    for (let i = 0; i < 699; i++) {
      await w.mod._test.budget.background(() => w.mod._test.budget.run(host, async () => {}, { who, hourly: 700 }))
    }

    // Part 2: occupy all 4 concurrency slots, queue the due background refresh of the SAME inbox list, then issue fresh: true
    t += 181_000 // cached lists are due; still in the same rolling hour with 699 background calls counted
    srv.resetCounts()
    const slotReleases = []
    const slotPromises = Array.from({ length: 4 }, () =>
      w.mod._test.budget.run(host, () => new Promise((res) => slotReleases.push(res)))
    )
    await new Promise((r) => setTimeout(r, 20))
    assert(w.mod._test.budget.inFlight(host) === 4, `expected 4 occupied slots, got ${w.mod._test.budget.inFlight(host)}`)

    // Trigger due background refresh -> returns cached immediately, queues its background fetch behind the 4 slots
    const bgAns = await w.handlers['reviews.list']({ repo })
    assert(bgAns.cache.fromCache === true, 'due read returned cached while background refresh queued')
    await new Promise((r) => setTimeout(r, 30))
    assert(srv.requests === 0, `background refresh must stay queued while 4 slots are full, sent ${srv.requests}`)

    // Issue the person's Refresh (fresh: true): must jump ahead of the queued background refresh
    let firstReqBgCount = null
    srv.state.onRequest = () => {
      if (firstReqBgCount === null) firstReqBgCount = w.mod._test.budget.count(who)
    }
    const freshPromise = w.handlers['reviews.list']({ repo, fresh: true })
    await new Promise((r) => setTimeout(r, 200))
    assert(srv.requests === 0, 'fresh: true waits only until one of the 4 slots frees')

    // Release 1 slot so the next queued call runs: user fresh: true must go before the queued background list (count stays 699 on first request)
    slotReleases.shift()()
    const r3 = await freshPromise
    assert(r3.cache.fromCache === false && r3.items.length === 2, `fresh: true while bg refresh queued should resolve fresh, got ${JSON.stringify(r3.cache)}`)
    assert(
      firstReqBgCount === 699,
      `person Refresh must go ahead of queued background refresh (expected count=699 on first request, got ${firstReqBgCount})`
    )
    while (slotReleases.length) slotReleases.shift()()
    await Promise.all(slotPromises)
    await new Promise((r) => setTimeout(r, 60))
    srv.state.onRequest = null

    // Part 1: now at 700 background requests (exhausted), fresh: true is STILL sent and not counted as background
    while (w.mod._test.budget.count(who) < 700) {
      await w.mod._test.budget.background(() => w.mod._test.budget.run(host, async () => {}, { who, hourly: 700 }))
    }
    assert(w.mod._test.budget.count(who) === 700, `expected 700 background count, got ${w.mod._test.budget.count(who)}`)
    srv.resetCounts()
    const r2 = await w.handlers['reviews.list']({ repo, fresh: true })
    assert(r2.cache.fromCache === false, 'fresh: true after 700 bg requests must hit server')
    assert(srv.requests > 0, `expected requests sent after 700 bg calls, got ${srv.requests}`)
    assert(w.mod._test.budget.count(who) === 700, `fresh: true must not count as background, got count=${w.mod._test.budget.count(who)}`)
  } finally {
    srv.releaseAll()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (f) fresh and unchanged: fresh: true load of 20 unchanged MRs sends no approvals request
await check('4.8f fresh and unchanged', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 20 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('48f', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_48F' }])
  const cacheDir = newCacheDir('48f')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 20, 'initial load returned 20 items')

    srv.resetCounts()
    t += 5000
    const r2 = await w.handlers['reviews.list']({ repo, fresh: true })
    assert(r2.cache.fromCache === false && r2.items.length === 20, 'fresh load returned 20 items from service')
    const approvals = srv.log.filter((x) => x.path.includes('/approvals'))
    assert(approvals.length === 0, `expected 0 approvals requests for 20 unchanged MRs on fresh: true, got ${approvals.length}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (e) cold read during a hold: nothing cached, hold active -> no items, one errors entry with hold message, holds filled (covers both saved login and installed CLI tool with no earlier sign-in)
await check('4.8e cold read during a hold', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 3 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('48e', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_48E' }])
  const cacheDir = newCacheDir('48e')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const holdEnd = w.mod._test.budget.noteLimit(host, { until: t + 90_000, scope: 'host' })
    srv.resetCounts()
    const r = await w.handlers['reviews.list']({ repo })
    assert(srv.requests === 0, `expected 0 requests on cold read during hold, got ${srv.requests}`)
    assert(r.items.length === 0, `expected 0 items for held cold host, got ${r.items.length}`)
    assert(
      r.errors.length === 1 && r.errors[0].includes(host) && /hold|limit|wait|resume|lifts/i.test(r.errors[0]),
      `expected one error with hold message for ${host}, got ${JSON.stringify(r.errors)}`
    )
    assert(
      Array.isArray(r.holds) && r.holds.length === 1 && r.holds[0].host === host && r.holds[0].until === holdEnd,
      `expected holds filled with host=${host} until=${holdEnd}, got ${JSON.stringify(r.holds)}`
    )
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }

  // Also with an installed CLI tool (glab) and no earlier sign-in result, alongside a second healthy host (A5)
  const srvHeld = createForgeServer('gitlab', { items: 2 })
  const srvOk = createForgeServer('github', { items: 2 })
  await srvHeld.listen()
  await srvOk.listen()
  const heldHost = `127.0.0.1:${srvHeld.port}`
  const repoHeld = makeRepo('48e-cli-held', `http://${heldHost}/group/proj.git`, 'gitlab')
  const repoOk = makeRepo('48e-cli-ok', 'https://github.com/o/r.git', 'github')
  writeCreds([{ origin: 'https://github.com', token: 'TOK_48E_GH' }]) // no saved login for held GitLab; glab CLI is installed
  const cacheDir2 = newCacheDir('48e-cli')
  const storage2 = new Map()
  const w2 = await startWorker({
    storage: storage2,
    cacheDir: cacheDir2,
    clock: () => t,
    workspaces: [
      { id: 'w-held', kind: 'folder', name: 'held', path: repoHeld, hostId: 'local' },
      { id: 'w-ok', kind: 'folder', name: 'ok', path: repoOk, hostId: 'local' }
    ],
    inboxInterval: 180_000,
    env: {
      GITX_API_KIND: 'github',
      GITX_API_BASE: `http://127.0.0.1:${srvOk.port}`,
      GIT_CONTROL_GLAB_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'gitlab',
      FAKE_FORGE_URL: `http://${heldHost}`
    }
  })
  try {
    const holdEnd2 = w2.mod._test.budget.noteLimit(heldHost, { until: t + 90_000, scope: 'host' })
    srvHeld.resetCounts()
    const r2 = await w2.handlers['reviews.list']({ repo: repoHeld })
    assert(srvHeld.requests === 0, `CLI held host must receive 0 requests, got ${srvHeld.requests}`)
    assert(r2.items.length === 2 && r2.items.every((x) => x.provider === 'github'), `healthy host rows must still return, got ${JSON.stringify(r2.items.map((x) => x.provider))}`)
    assert(r2.errors.some((e) => e.includes(heldHost) && /hold|limit|wait|resume|lifts/i.test(e)), `expected hold error for ${heldHost}, got ${JSON.stringify(r2.errors)}`)
    assert(r2.holds.some((x) => x.host === heldHost && x.until === holdEnd2), `expected holds to include ${heldHost}, got ${JSON.stringify(r2.holds)}`)
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srvHeld.close()
    await srvOk.close()
  }
})

// ==================== Phase 4 Review Fix Round 1 (Part A: A1 to A11) ====================

// A1: remote machine's inbox does not overwrite desktop status bar; change message is scoped to remote host
await check('A1 remote inbox does not overwrite desktop status bar', async () => {
  let t = T0
  const srv = createForgeServer('github', { items: 0 })
  await srv.listen()
  const localTok = 'TOK_A1_LOCAL'
  const remoteTok = 'TOK_A1_REMOTE'
  srv.state.byAuth = new Map([
    [
      `Bearer ${localTok}`,
      { user: 'alice', items: [{ n: 1, title: 'Desktop PR 1', author: 'alice', updated: '2026-12-01T10:00:00Z', host: 'github.com' }] }
    ],
    [
      `Bearer ${remoteTok}`,
      {
        user: 'bob',
        items: [10, 11, 12, 13].map((n) => ({ n, title: `Remote PR ${n}`, author: 'bob', updated: '2026-12-01T10:00:00Z', host: 'github.com' }))
      }
    ]
  ])
  const homeB = path.join(W, 'a1-remote-home')
  fs.mkdirSync(homeB, { recursive: true })
  writeCreds([{ origin: 'https://github.com', token: localTok }])
  writeCreds([{ origin: 'https://github.com', token: remoteTok }], path.join(homeB, '.gitconfig'))
  const localRepo = makeRepo('a1-local', 'https://github.com/o/r.git', 'github')
  const remoteRepo = makeRepo('a1-remote', 'https://github.com/o/r.git', 'github')
  const cacheDir = newCacheDir('a1')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces: [{ id: 'w-loc', kind: 'folder', name: 'r', path: localRepo, hostId: 'local' }],
    withStatusBar: true,
    inboxInterval: 180_000,
    env: {
      GITX_API_KIND: 'github',
      GITX_API_BASE: `http://127.0.0.1:${srv.port}`,
      FAKE_SSH_HOMES: JSON.stringify({ 'srv-b': homeB }),
      FAKE_ORCA_ENVS: JSON.stringify([])
    }
  })
  try {
    // Load desktop inbox -> desktop status bar shows 1 PR
    await w.mod._test.tick()
    await new Promise((r) => setTimeout(r, 150))
    const beforeBar = w.barUpdates.filter((b) => b.id === 'reviews').pop()
    assert(beforeBar?.text?.includes('MR/PR 1'), `expected desktop status bar MR/PR 1, got ${JSON.stringify(beforeBar)}`)
    const barCountBefore = w.barUpdates.filter((b) => b.id === 'reviews').length
    const postsBefore = w.posts.filter((p) => p.name === 'reviews.changed').length

    // Load remote inbox via ssh:// locator -> must NOT overwrite desktop status bar with MR/PR 4
    const remRes = await w.handlers['reviews.list']({ repo: `ssh://srv-b${remoteRepo}` })
    assert(remRes.items.length === 4, `expected 4 remote items, got ${remRes.items.length}`)
    await new Promise((r) => setTimeout(r, 200))

    const afterBars = w.barUpdates.filter((b) => b.id === 'reviews').slice(barCountBefore)
    assert(
      !afterBars.some((b) => b.text?.includes('MR/PR 4') || b.tooltip?.includes('Remote PR')),
      `remote inbox overwrote desktop status bar: ${JSON.stringify(afterBars)}`
    )
    const remotePosts = w.posts.filter((p) => p.name === 'reviews.changed').slice(postsBefore)
    assert(
      remotePosts.length >= 1 && remotePosts.every((p) => p.data?.host === 'srv-b'),
      `remote reviews.changed must be scoped to host srv-b, got ${JSON.stringify(remotePosts)}`
    )
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// A2: CLI identity returns null when any token env var honoured by gh or glab is set
await check('A2 cli identity is null when any tool token env var is set', async () => {
  const glabDir = path.join(W, 'a2-glab-cfg')
  fs.mkdirSync(glabDir, { recursive: true })
  fs.writeFileSync(path.join(glabDir, 'config.yml'), 'hosts:\n  gitlab.com:\n    user: ana\n  gl.example.test:\n    user: bob\n')
  const cacheDir = newCacheDir('a2')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_CLI_USER: 'ana',
      GLAB_CONFIG_DIR: glabDir
    }
  })
  const ghDotCom = { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: '' }
  const ghCloud = { kind: 'github', host: 'acme.ghe.com', hostname: 'acme.ghe.com', protocol: 'https', path: '' }
  const ghLocal = { kind: 'github', host: 'github.localhost', hostname: 'github.localhost', protocol: 'https', path: '' }
  const ghes = { kind: 'github', host: 'ghes.example.test', hostname: 'ghes.example.test', protocol: 'https', path: '' }
  const gl = { kind: 'gitlab', host: 'gitlab.com', hostname: 'gitlab.com', protocol: 'https', path: '' }

  const withEnv = async (k, v, fn) => {
    const prev = process.env[k]
    process.env[k] = v
    try {
      return await fn()
    } finally {
      if (prev === undefined) delete process.env[k]
      else process.env[k] = prev
    }
  }
  try {
    // Baseline: no token env vars -> cli:ana
    assert((await w.mod._test.whoFor(ghDotCom, 'cli')) === 'cli:ana', 'baseline github.com should be cli:ana')
    assert((await w.mod._test.whoFor(ghes, 'cli')) === 'cli:ana', 'baseline GHES should be cli:ana')
    assert((await w.mod._test.whoFor(gl, 'cli')) === 'cli:ana', 'baseline gitlab.com should be cli:ana')

    // gh dotcom/cloud/localhost: GH_TOKEN and GITHUB_TOKEN
    for (const v of ['GH_TOKEN', 'GITHUB_TOKEN']) {
      for (const h of [ghDotCom, ghCloud, ghLocal]) {
        const res = await withEnv(v, 'tok', () => w.mod._test.whoFor(h, 'cli'))
        assert(res === null, `expected null for ${h.host} with ${v}, got ${res}`)
      }
    }
    // gh enterprise: GH_ENTERPRISE_TOKEN and GITHUB_ENTERPRISE_TOKEN
    for (const v of ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) {
      const res = await withEnv(v, 'tok', () => w.mod._test.whoFor(ghes, 'cli'))
      assert(res === null, `expected null for GHES with ${v}, got ${res}`)
    }
    // glab: GITLAB_TOKEN, GITLAB_ACCESS_TOKEN, OAUTH_TOKEN, GLAB_TOKEN, CI_JOB_TOKEN
    for (const v of ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'GLAB_TOKEN', 'CI_JOB_TOKEN']) {
      const res = await withEnv(v, 'tok', () => w.mod._test.whoFor(gl, 'cli'))
      assert(res === null, `expected null for glab with ${v}, got ${res}`)
    }
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
  }
})

// A3: a 401 during item details drops revoked rows and posts reviews.changed
await check('A3 401 during item details drops revoked rows and posts reviews.changed', async () => {
  let t = T0
  let approvals401 = false
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (p === '/user') return send(200, { username: 'me' })
    if (/\/merge_requests$/.test(p)) {
      if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
      return send(200, [{
        iid: 1, project_id: 5, title: 'Revoked MR', author: { username: 'me' }, state: 'opened',
        web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/1`,
        references: { full: 'group/proj!1' }, source_branch: 'b1', target_branch: 'main', sha: 's1',
        created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
        reviewers: [{ username: 'me' }], assignees: [], head_pipeline: { status: 'success' }
      }], { 'x-total': '1' })
    }
    if (/\/approvals$/.test(p)) {
      if (approvals401) return send(401, { message: '401 Unauthorized' })
      return send(200, { approvals_required: 1, approved_by: [], user_has_approved: false })
    }
    if (/\/merge_requests\/1$/.test(p)) return send(200, { iid: 1, project_id: 5, head_pipeline: { status: 'success' } })
    if (/^\/projects\/5$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
    if (/protected_branches/.test(p)) return send(200, [])
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('a3', `http://${host}/group/proj.git`, 'gitlab')
  writeCreds([{ origin: `http://${host}`, token: 'TOK_A3' }])
  const cacheDir = newCacheDir('a3')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4` }
  })
  try {
    // Part 1: cold load where list is 200 but /approvals returns 401 -> must NOT return the revoked row
    approvals401 = true
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 0, `401 during item details must drop revoked rows, got ${r1.items.length} items`)
    assert(r1.errors.some((e) => e.includes('401')), `expected 401 error entry, got ${JSON.stringify(r1.errors)}`)

    // Part 2: after clearing block and caching normally, a background detail 401 must post reviews.changed
    approvals401 = false
    t += 181_000
    const r2 = await w.handlers['reviews.list']({ repo, fresh: true })
    assert(r2.items.length === 1, 'recovered load should have 1 item')
    await new Promise((r) => setTimeout(r, 150))
    const postsBefore = w.posts.filter((p) => p.name === 'reviews.changed').length

    // Trigger background refresh where CI is rechecked after 15m and approvals returns 401 (or fresh: true detail 401)
    approvals401 = true
    // Delete mr record so approvals runs on next background refresh, or advance 15m and trigger detail 401 via fresh: false with updated?
    // Simulate a direct 401 during background detail fetch by bumping updated_at? Better: call forgeApi 401 directly via background refresh
    // Even cleaner: advance 181s, server returns updated_at bumped on list (200) and 401 on /approvals!
    const ctx = await w.mod._test.ctxFor({ kind: 'gitlab', host, hostname: '127.0.0.1', protocol: 'http', path: '' }, null, 'git')
    w.mod._test.cache.delete(JSON.stringify([ctx.exec, ctx.host, ctx.who, 'mr', `http://${host}/group/proj/-/merge_requests/1`]))
    t += 181_000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
    const after = await settled
    await new Promise((r) => setTimeout(r, 150))
    const postsAfter = w.posts.filter((p) => p.name === 'reviews.changed').length
    assert(after.items.length === 0, `settled answer after detail 401 must have 0 items, got ${after.items.length}`)
    assert(postsAfter > postsBefore, `blockHost during detail 401 must post reviews.changed, got ${postsAfter - postsBefore}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// A4: failed detail requests on first load stay due (approvals, CI, permissions)
await check('A4 failed detail request on first load stays due for approvals, CI and permissions', async () => {
  let t = T0
  let failDetails = true
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (p === '/user') return send(200, { username: 'me' })
    if (/\/merge_requests$/.test(p)) {
      if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
      return send(200, [
        {
          iid: 1, project_id: 5, title: 'MR 1', author: { username: 'ann' }, state: 'opened',
          web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/1`,
          references: { full: 'group/proj!1' }, source_branch: 'b1', target_branch: 'main', sha: 's1',
          created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
          reviewers: [{ username: 'me' }], assignees: [], head_pipeline: { status: 'success' }
        },
        {
          iid: 2, project_id: 5, title: 'MR 2', author: { username: 'me' }, state: 'opened',
          web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/2`,
          references: { full: 'group/proj!2' }, source_branch: 'b2', target_branch: 'main', sha: 's2',
          created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
          reviewers: [], assignees: [], head_pipeline: { status: 'success' }
        }
      ], { 'x-total': '2' })
    }
    if (p === '/projects/5/merge_requests/1/approvals') {
      if (failDetails) return send(500, { message: 'db error' })
      return send(200, { approvals_required: 1, approved_by: [{ user: { username: 'me' } }], user_has_approved: true })
    }
    if (p === '/projects/5/merge_requests/2/approvals') {
      return send(200, { approvals_required: 1, approved_by: [], user_has_approved: false })
    }
    if (p === '/projects/5/merge_requests/1') return send(200, { iid: 1, project_id: 5, head_pipeline: { status: 'success' } })
    if (p === '/projects/5/merge_requests/2') {
      if (failDetails) return send(500, { message: 'ci error' })
      return send(200, { iid: 2, project_id: 5, head_pipeline: { status: 'failed' } })
    }
    if (p === '/projects/5') return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
    if (p === '/projects/5/protected_branches') {
      if (failDetails) return send(500, { message: 'perm error' })
      return send(200, [{ name: 'main', merge_access_levels: [{ access_level: 40 }] }]) // requires Maintainer (40) -> canMerge=false
    }
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('a4', `http://${host}/group/proj.git`, 'gitlab')
  writeCreds([{ origin: `http://${host}`, token: 'TOK_A4' }])
  const cacheDir = newCacheDir('a4')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4` }
  })
  try {
    // First load: MR 1 approvals fails (500), MR 2 CI fails (500), protected_branches fails (500)
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 2, 'first load returned 2 items')

    // Server heals, updated_at and sha do NOT change
    failDetails = false
    srv.resetCounts()
    t += 181_000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
    const r2 = await settled

    const mr1 = r2.items.find((x) => x.number === 1)
    const mr2 = r2.items.find((x) => x.number === 2)
    assert(srv.log.some((x) => x.path.endsWith('/merge_requests/1/approvals')), 'failed MR 1 approvals must be requested again')
    assert(srv.log.some((x) => x.path.endsWith('/merge_requests/2')), 'failed MR 2 CI must be requested again')
    assert(srv.log.some((x) => x.path.endsWith('/protected_branches')), 'failed protected_branches permission must be requested again')
    assert(mr1?.myApproved === true, `MR 1 should now show myApproved=true, got ${JSON.stringify(mr1)}`)
    assert(mr2?.ci === 'failed', `MR 2 should now show ci=failed, got ${JSON.stringify(mr2)}`)
    assert(mr1?.canMerge === false, `protected branch rule should yield canMerge=false, got ${mr1?.canMerge}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// A7: a cold list that fails (404) is remembered for one interval and reported in errors and cache.failed
await check('A7 failed cold list is remembered for one interval and reported', async () => {
  let t = T0
  let missingFixed = false
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (p === '/user') return send(200, { username: 'me' })
    if (p === '/projects/group%2Fmissing/merge_requests') {
      if (!missingFixed) return send(404, { message: '404 Project Not Found' })
      return send(200, [{
        iid: 99, project_id: 9, title: 'Found MR', author: { username: 'ann' }, state: 'opened',
        web_url: `http://127.0.0.1:${srv.port}/group/missing/-/merge_requests/99`,
        references: { full: 'group/missing!99' }, source_branch: 'f', target_branch: 'main', sha: 's99',
        created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
        reviewers: [], assignees: [], head_pipeline: { status: 'success' }
      }], { 'x-total': '1' })
    }
    if (/\/merge_requests$/.test(p)) {
      if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
      return send(200, [{
        iid: 1, project_id: 5, title: 'Main MR', author: { username: 'me' }, state: 'opened',
        web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/1`,
        references: { full: 'group/proj!1' }, source_branch: 'b1', target_branch: 'main', sha: 's1',
        created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
        reviewers: [{ username: 'me' }], assignees: [], head_pipeline: { status: 'success' }
      }], { 'x-total': '1' })
    }
    if (/\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
    if (/\/merge_requests\/\d+$/.test(p)) return send(200, { iid: 1, project_id: 5, head_pipeline: { status: 'success' } })
    if (/^\/projects\/\d+$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
    if (/protected_branches/.test(p)) return send(200, [])
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repoMain = makeRepo('a7-main', `http://${host}/group/proj.git`, 'gitlab')
  const repoMissing = makeRepo('a7-miss', `http://${host}/group/missing.git`, 'gitlab')
  writeCreds([{ origin: `http://${host}`, token: 'TOK_A7' }])
  const cacheDir = newCacheDir('a7')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces: [
      { id: 'w1', kind: 'folder', name: 'proj', path: repoMain, hostId: 'local' },
      { id: 'w2', kind: 'folder', name: 'missing', path: repoMissing, hostId: 'local' }
    ],
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4` }
  })
  try {
    // Call 1: missing project fails 404 (must NOT sleep 800ms retrying 404), reported in errors and cache.failed
    const t1 = Date.now()
    const r1 = await w.handlers['reviews.list']({ repo: repoMain })
    const d1 = Date.now() - t1
    const missReqs1 = srv.log.filter((x) => x.path.includes('group%2Fmissing')).length
    assert(missReqs1 === 1, `404 must not retry twice on cold load, got ${missReqs1} requests (took ${d1}ms)`)
    assert(r1.items.length === 1, 'healthy project items should still return')
    assert(r1.cache.failed === true, `expected cache.failed=true after cold 404, got ${JSON.stringify(r1.cache)}`)
    assert(r1.errors.some((e) => e.includes('group/missing') && /404|Not Found/i.test(e)), `expected error naming group/missing 404, got ${JSON.stringify(r1.errors)}`)

    // Call 2 (5s later, within interval): 0 requests, fast (<200ms), still reports failure
    srv.resetCounts()
    t += 5_000
    const t2 = Date.now()
    const r2 = await w.handlers['reviews.list']({ repo: repoMain })
    const d2 = Date.now() - t2
    assert(d2 < 200, `second reviews.list must not wait 800ms retrying 404 (took ${d2}ms)`)
    assert(srv.requests === 0, `expected 0 requests within interval for failed cold list, got ${srv.requests}`)
    assert(r2.items.length === 1, 'healthy items composed at once')
    assert(r2.cache.failed === true, `expected cache.failed=true within interval, got ${JSON.stringify(r2.cache)}`)
    assert(r2.errors.some((e) => e.includes('group/missing')), `expected cached cold error in errors, got ${JSON.stringify(r2.errors)}`)

    // Call 3 (after 1 interval, project now returns 200): recovers cleanly in background
    missingFixed = true
    srv.resetCounts()
    t += 181_000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repoMain)
    const r3 = await settled
    assert(r3.items.some((x) => x.number === 99), `expected recovered project MR #99, got ${JSON.stringify(r3.items.map((x) => x.number))}`)
    assert(r3.cache.failed === false, `expected cache.failed=false after recovery, got ${JSON.stringify(r3.cache)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// A8: one GitHub search returning a real 403 keeps the other healthy searches on saved login
await check('A8 single GitHub search 403 keeps other searches on saved login', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname
    if (p === '/user') return send(200, { login: 'me' })
    if (p === '/search/issues') {
      const q = u.searchParams.get('q') || ''
      if (/is:merged/.test(q)) return send(200, { items: [] })
      if (/repo:o\/r/.test(q)) {
        return send(403, { message: 'Resource not accessible by integration' })
      }
      return send(200, {
        items: [{
          html_url: 'https://github.com/o/other/pull/7', number: 7, title: 'Healthy PR 7',
          repository_url: 'https://api.github.com/repos/o/other', user: { login: 'me' },
          updated_at: '2026-12-01T10:00:00Z', state: 'open', draft: false, labels: [], comments: 0, assignees: []
        }]
      })
    }
    if (/\/pulls\/\d+$/.test(p)) return send(200, { number: 7, head: { sha: 's7' }, state: 'open' })
    if (/\/reviews$/.test(p)) return send(200, [])
    if (/\/check-runs$/.test(p)) return send(200, { check_runs: [{ status: 'completed', conclusion: 'success' }] })
    if (/\/status$/.test(p)) return send(200, { statuses: [] })
    if (/^\/repos\/[^/]+\/[^/]+$/.test(p)) return send(200, { permissions: { push: true } })
    send(200, [])
  })
  const repo = makeRepo('a8', 'https://github.com/o/r.git', 'github')
  writeCreds([{ origin: 'https://github.com', token: 'TOK_A8' }])
  const cacheDir = newCacheDir('a8')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
  })
  try {
    const r = await w.handlers['reviews.list']({ repo })
    assert(r.items.length === 1 && r.items[0].number === 7, `expected healthy PR 7 to survive single search 403, got ${JSON.stringify(r.items)}`)
    assert(r.errors.some((e) => /403|not allowed/i.test(e)), `expected 403 error recorded, got ${JSON.stringify(r.errors)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// A9: GitHub search with incomplete_results: true keeps complete cached list
await check('A9 GitHub search incomplete_results keeps complete cached list', async () => {
  let t = T0
  let incomplete = false
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname
    if (p === '/user') return send(200, { login: 'me' })
    if (p === '/search/issues') {
      const q = u.searchParams.get('q') || ''
      if (/is:merged/.test(q)) return send(200, { items: [] })
      const all = [1, 2, 3, 4, 5].map((n) => ({
        html_url: `https://github.com/o/r/pull/${n}`, number: n, title: `PR ${n}`,
        repository_url: 'https://api.github.com/repos/o/r', user: { login: 'me' },
        updated_at: '2026-12-01T10:00:00Z', state: 'open', draft: false, labels: [], comments: 0, assignees: []
      }))
      if (incomplete) return send(200, { incomplete_results: true, items: all.slice(0, 1) })
      return send(200, { incomplete_results: false, items: all })
    }
    if (/\/pulls\/\d+$/.test(p)) return send(200, { number: 1, head: { sha: 's1' }, state: 'open' })
    if (/\/reviews$/.test(p)) return send(200, [])
    if (/\/check-runs$/.test(p)) return send(200, { check_runs: [{ status: 'completed', conclusion: 'success' }] })
    if (/\/status$/.test(p)) return send(200, { statuses: [] })
    if (/^\/repos\/[^/]+\/[^/]+$/.test(p)) return send(200, { permissions: { push: true } })
    send(200, [])
  })
  const repo = makeRepo('a9', 'https://github.com/o/r.git', 'github')
  writeCreds([{ origin: 'https://github.com', token: 'TOK_A9' }])
  const cacheDir = newCacheDir('a9')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 5, 'initial load has 5 PRs')

    incomplete = true
    t += 181_000
    const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
    const r2 = await settled
    assert(r2.items.length === 5, `incomplete_results must not overwrite 5 cached PRs, got ${r2.items.length}`)
    assert(r2.cache.failed === true, `expected cache.failed=true on incomplete_results, got ${JSON.stringify(r2.cache)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// A10: error messages and stored block scrub plain and encoded credentials
await check('A10 error messages and stored block scrub plain and encoded credentials', async () => {
  let t = T0
  const glTok = 'SUPER_SECRET_GL_TOKEN_A10'
  const bbTok = 'SUPER_SECRET_BB_TOKEN_A10'
  const bbBasic = Buffer.from(`bbuser:${bbTok}`).toString('base64')
  const srv = await startServer((rq, rs, u, send) => {
    const auth = rq.headers.authorization || rq.headers['private-token'] || ''
    if (u.pathname.includes('/api/v4/')) {
      return send(401, { message: `Rejected credential ${auth} raw=${glTok}` })
    }
    if (u.pathname.includes('/500')) {
      return send(500, `Proxy echoed header ${auth} and basic ${bbBasic} and raw ${bbTok}`)
    }
    return send(401, { error: { message: `Denied ${auth} (${bbBasic}) ${bbTok}` } })
  })
  const glHost = `127.0.0.1:${srv.port}`
  const repoGl = makeRepo('a10-gl', `http://${glHost}/group/proj.git`, 'gitlab')
  writeCreds([
    { origin: `http://${glHost}`, user: 'u', token: glTok },
    { origin: 'https://bitbucket.org', user: 'bbuser', token: bbTok }
  ])
  const cacheDir = newCacheDir('a10')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${glHost}/api/v4` }
  })
  try {
    // 1. GitLab 401 echoing plain token + Authorization header (both live error and stored blockHost error)
    const r1 = await w.handlers['reviews.list']({ repo: repoGl })
    const r2 = await w.handlers['reviews.list']({ repo: repoGl }) // reads stored blockHost message
    const glDump = JSON.stringify({ e1: r1.errors, e2: r2.errors, logs: w.logs })
    assert(!glDump.includes(glTok), `GitLab error/block leaked plain token: ${glDump}`)

    // 2. Bitbucket 401 and 500 echoing Basic base64 and plain token
    const bbWhere = { kind: 'bitbucket', host: 'bitbucket.org', hostname: 'bitbucket.org', protocol: 'https', path: 'ws/app' }
    let e401 = ''
    let e500 = ''
    await w.mod._test.forgeApi(bbWhere, 'GET', '/user').catch((e) => (e401 = e.message))
    await w.mod._test.forgeApi(bbWhere, 'GET', '/500').catch((e) => (e500 = e.message))
    for (const msg of [e401, e500]) {
      assert(!msg.includes(bbTok), `Bitbucket error leaked plain token: ${msg}`)
      assert(!msg.includes(bbBasic), `Bitbucket error leaked base64 credential: ${msg}`)
    }
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// A11: reviewAct and runMergeJob do not await a slow host inbox refresh
await check('A11 reviewAct and runMergeJob do not await slow host refresh', async () => {
  let t = T0
  let holdLists = false
  const heldLists = []
  let mergedIds = new Set()
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (/\/merge_requests$/.test(p)) {
      const reply = () => {
        if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
        send(200, [1, 2].filter((n) => !mergedIds.has(n)).map((n) => ({
          iid: n, project_id: 5, title: `MR ${n}`, author: { username: 'me' }, state: 'opened',
          web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/${n}`,
          references: { full: `group/proj!${n}` }, source_branch: `b${n}`, target_branch: 'main', sha: `s${n}`,
          created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
          reviewers: [{ username: 'me' }], assignees: [], head_pipeline: { status: 'success' }
        })), { 'x-total': '2' })
      }
      // Hold one slow list (reviewer_username=) so the refresh stays pending while 3 of 4 host slots stay open for actions/queue
      if (holdLists && u.searchParams.get('reviewer_username')) {
        heldLists.push(reply)
        return
      }
      return reply()
    }
    if (p === '/user') return send(200, { username: 'me' })
    if (rq.method === 'POST' && /\/merge_requests\/(\d+)\/approve$/.test(p)) return send(200, { approved: true })
    if (rq.method === 'PUT' && /\/merge_requests\/(\d+)\/merge$/.test(p)) {
      const iid = +p.match(/\/merge_requests\/(\d+)\/merge$/)[1]
      mergedIds.add(iid)
      return send(200, { iid, state: 'merged' })
    }
    if (/\/merge_requests\/(\d+)\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [{ user: { username: 'me' } }], user_has_approved: true })
    if (/\/merge_requests\/(\d+)\/(notes|commits|changes|discussions)$/.test(p)) return send(200, [])
    if (/\/merge_requests\/(\d+)$/.test(p)) {
      const iid = +p.match(/\/merge_requests\/(\d+)$/)[1]
      return send(200, {
        iid, project_id: 5, title: `MR ${iid}`, state: mergedIds.has(iid) ? 'merged' : 'opened',
        author: { username: 'me' }, source_branch: `b${iid}`, target_branch: 'main', sha: `s${iid}`,
        merge_status: 'can_be_merged', detailed_merge_status: 'mergeable', has_conflicts: false,
        head_pipeline: { status: 'success' }, reviewers: [], assignees: [], labels: []
      })
    }
    if (/^\/projects\/5$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
    if (/protected_branches/.test(p)) return send(200, [])
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('a11', `http://${host}/group/proj.git`, 'gitlab')
  writeCreds([{ origin: `http://${host}`, token: 'TOK_A11' }])
  const cacheDir = newCacheDir('a11')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4`, GITX_QUEUE_POLL: '20' }
  })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 2, 'initial load has 2 items')

    // Hold all inbox list responses so a forced refresh would block indefinitely if awaited
    holdLists = true

    // 1. Direct reviewAct must return immediately without awaiting the held list refresh
    const actStart = Date.now()
    const actRes = await Promise.race([
      w.handlers['reviews.act']({ ...r1.items[0], action: 'approve' }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('reviews.act blocked on held inbox refresh')), 800))
    ])
    assert(actRes?.ok === true && Date.now() - actStart < 600, `reviews.act should return immediately, took ${Date.now() - actStart}ms`)

    // 2. Merge queue with 2 items: job 2 must proceed and merge while inbox list refresh is still held
    await w.handlers['reviews.queue']({ items: r1.items.map((x) => ({ ...x, wantApprove: false })), approve: false })
    const deadline = Date.now() + 2000
    let done = false
    while (Date.now() < deadline) {
      const qs = await w.handlers['reviews.queueState']()
      if (qs.jobs.length === 2 && qs.jobs.every((j) => j.state === 'merged')) {
        done = true
        break
      }
      await new Promise((r) => setTimeout(r, 30))
    }
    assert(done, 'merge queue job 2 must complete without waiting on held inbox refresh')
    const waitHeld = Date.now() + 1000
    while (heldLists.length === 0 && Date.now() < waitHeld) await new Promise((r) => setTimeout(r, 20))
    assert(heldLists.length > 0, 'forced inbox refresh should still have been started in the background')
  } finally {
    holdLists = false
    for (const fn of heldLists.splice(0)) fn()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// ==================== Phase 4 Review Fix Round 2 (C1, C2, C3, C5, C6, C7) ====================

// C1: CLI account switch during a refresh stores nothing under the old account and returns nothing of that refresh
await check('C1 cli account switch during refresh stores nothing and returns nothing', async () => {
  // Part 1: GitHub CLI (gh) switching from ana -> bob while search request is in flight
  {
    let t = T0
    let activeUser = 'ana'
    let holdSearch = false
    const heldSearches = []
    const srv = await startServer((rq, rs, u, send) => {
      if (u.pathname === '/user') return send(200, { login: activeUser })
      if (u.pathname === '/search/issues') {
        const reply = () => {
          const item =
            activeUser === 'ana'
              ? { html_url: 'https://github.com/o/r/pull/10', number: 10, title: 'Ana PR 10', repository_url: 'https://api.github.com/repos/o/r', user: { login: 'ana' }, updated_at: '2026-12-01T10:00:00Z', state: 'open', draft: false, labels: [], comments: 0, assignees: [] }
              : { html_url: 'https://github.com/o/r/pull/99', number: 99, title: 'Bob Secret PR 99', repository_url: 'https://api.github.com/repos/o/r', user: { login: 'bob' }, updated_at: '2026-12-01T11:00:00Z', state: 'open', draft: false, labels: [], comments: 0, assignees: [] }
          send(200, { items: [item] })
        }
        if (holdSearch) {
          heldSearches.push(reply)
          return
        }
        return reply()
      }
      if (/\/pulls\/\d+$/.test(u.pathname)) return send(200, { number: 10, head: { sha: 's10' }, statusCheckRollup: [] })
      if (/\/reviews$/.test(u.pathname)) return send(200, [])
      if (/^\/repos\/o\/r$/.test(u.pathname)) return send(200, { permissions: { push: true } })
      send(200, [])
    })
    const repo = makeRepo('c1-gh', 'https://github.com/o/r.git', 'github')
    writeCreds()
    const userFile = path.join(W, 'c1-gh-user.txt')
    fs.writeFileSync(userFile, 'ana\n')
    const cacheDir = newCacheDir('c1-gh')
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      inboxInterval: 180_000,
      env: {
        GIT_CONTROL_GH_BIN: FAKE_CLI,
        FAKE_FORGE_KIND: 'github',
        FAKE_FORGE_URL: `http://127.0.0.1:${srv.port}`,
        FAKE_FORGE_CLI_USER_FILE: userFile
      }
    })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 1 && r1.items[0].number === 10, `expected Ana PR 10 initially, got ${JSON.stringify(r1.items)}`)

      // Hold forced refresh started under ana; switch CLI account to bob while request is in flight
      holdSearch = true
      const freshP = w.handlers['reviews.list']({ repo, fresh: true })
      const waitHold = Date.now() + 2000
      while (heldSearches.length === 0 && Date.now() < waitHold) await new Promise((r) => setTimeout(r, 15))
      assert(heldSearches.length > 0, 'expected gh search to be held in flight')
      activeUser = 'bob'
      fs.writeFileSync(userFile, 'bob\n')
      holdSearch = false
      for (const fn of heldSearches.splice(0)) fn()

      const rSwitched = await freshP
      assert(
        rSwitched.items.filter((x) => x.host === 'github.com').length === 0,
        `gh switched refresh must return nothing for github.com, got ${JSON.stringify(rSwitched.items)}`
      )

      // Switch back to ana with server held: ana's cache must NOT hold Bob's PR 99
      fs.writeFileSync(userFile, 'ana\n')
      holdSearch = true
      const rAna = await w.handlers['reviews.list']({ repo })
      assert(
        !rAna.items.some((x) => x.number === 99),
        `Bob PR 99 must never be stored under ana's gh cache keys: ${JSON.stringify(rAna.items)}`
      )
      assert(rAna.items.some((x) => x.number === 10), `Ana PR 10 should stay intact in ana's cache: ${JSON.stringify(rAna.items)}`)
    } finally {
      holdSearch = false
      for (const fn of heldSearches.splice(0)) fn()
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // Part 2: GitLab CLI (glab) switching config.yml user ana -> bob while list is in flight
  {
    let t = T0
    let activeUser = 'ana'
    let holdList = false
    const heldLists = []
    const srv = await startServer((rq, rs, u, send) => {
      const gp = u.pathname.replace(/^\/api\/v4/, '')
      if (gp === '/user') return send(200, { username: activeUser })
      if (/\/merge_requests$/.test(gp)) {
        const reply = () => {
          if (u.searchParams.get('state') === 'merged') return send(200, [])
          const item =
            activeUser === 'ana'
              ? { iid: 20, project_id: 5, title: 'Ana MR 20', author: { username: 'ana' }, state: 'opened', web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/20`, references: { full: 'group/proj!20' }, source_branch: 'b20', target_branch: 'main', sha: 's20', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z', reviewers: [], assignees: [], head_pipeline: { status: 'success' } }
              : { iid: 88, project_id: 5, title: 'Bob Secret MR 88', author: { username: 'bob' }, state: 'opened', web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/88`, references: { full: 'group/proj!88' }, source_branch: 'b88', target_branch: 'main', sha: 's88', created_at: '2026-12-01T11:00:00Z', updated_at: '2026-12-01T11:00:00Z', reviewers: [], assignees: [], head_pipeline: { status: 'success' } }
          send(200, [item])
        }
        if (holdList) {
          heldLists.push(reply)
          return
        }
        return reply()
      }
      if (/\/approvals$/.test(gp)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
      if (/\/merge_requests\/\d+$/.test(gp)) return send(200, { iid: 20, project_id: 5, head_pipeline: { status: 'success' } })
      if (/^\/projects\/\d+$/.test(gp)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
      if (/protected_branches/.test(gp)) return send(200, [])
      send(200, [])
    })
    const host = `127.0.0.1:${srv.port}`
    const repo = makeRepo('c1-gl', `http://${host}/group/proj.git`, 'gitlab')
    writeCreds()
    const glabDir = path.join(W, 'c1-glab-cfg')
    fs.mkdirSync(glabDir, { recursive: true })
    const writeGlabUser = (u) => fs.writeFileSync(path.join(glabDir, 'config.yml'), `hosts:\n  ${host}:\n    user: ${u}\n    token: dummy\n`)
    writeGlabUser('ana')
    const cacheDir = newCacheDir('c1-gl')
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      inboxInterval: 180_000,
      env: {
        GIT_CONTROL_GLAB_BIN: FAKE_CLI,
        FAKE_FORGE_KIND: 'gitlab',
        FAKE_FORGE_URL: `http://${host}`,
        GLAB_CONFIG_DIR: glabDir
      }
    })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 1 && r1.items[0].number === 20, `expected Ana MR 20 initially, got ${JSON.stringify(r1.items)}`)

      holdList = true
      const freshP = w.handlers['reviews.list']({ repo, fresh: true })
      const waitHold = Date.now() + 2000
      while (heldLists.length === 0 && Date.now() < waitHold) await new Promise((r) => setTimeout(r, 15))
      assert(heldLists.length > 0, 'expected glab list to be held in flight')
      activeUser = 'bob'
      writeGlabUser('bob')
      holdList = false
      for (const fn of heldLists.splice(0)) fn()

      const rSwitched = await freshP
      assert(
        rSwitched.items.filter((x) => x.host === host).length === 0,
        `glab switched refresh must return nothing for ${host}, got ${JSON.stringify(rSwitched.items)}`
      )

      writeGlabUser('ana')
      holdList = true
      const rAna = await w.handlers['reviews.list']({ repo })
      assert(!rAna.items.some((x) => x.number === 88), `Bob MR 88 must never be stored under ana's glab cache keys: ${JSON.stringify(rAna.items)}`)
      assert(rAna.items.some((x) => x.number === 20), `Ana MR 20 should stay intact in ana's cache: ${JSON.stringify(rAna.items)}`)
    } finally {
      holdList = false
      for (const fn of heldLists.splice(0)) fn()
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }
})

// C2: final 401 on the last signed-in host repaints the status bar so revoked count and titles are cleared
await check('C2 final 401 on last signed-in host clears status bar', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 3 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('c2', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_C2' }])
  const cacheDir = newCacheDir('c2')
  const storage = new Map()
  const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces,
    withStatusBar: true,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.mod._test.tick()
    const beforeBar = w.barUpdates.filter((b) => b.id === 'reviews').pop()
    assert(beforeBar && beforeBar.text.includes('MR/PR 3'), `expected initial status bar MR/PR 3, got ${JSON.stringify(beforeBar)}`)

    // Revoke token: due refresh receives 401 -> blockHost deletes all lists and schedules inboxChanged repaint
    const updatesBefore = w.barUpdates.filter((b) => b.id === 'reviews').length
    srv.state.status = 401
    t += 181_000
    await w.handlers['reviews.list']({ repo })
    const deadline = Date.now() + 1500
    while (w.barUpdates.filter((b) => b.id === 'reviews').length <= updatesBefore && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const afterBar = w.barUpdates.filter((b) => b.id === 'reviews').pop()
    assert(
      w.barUpdates.filter((b) => b.id === 'reviews').length > updatesBefore &&
        (!afterBar.visible || (afterBar.text === 'MR/PR 0' && !afterBar.tooltip.includes('Item 1'))),
      `status bar must clear revoked host count and titles after 401, got ${JSON.stringify(afterBar)}`
    )
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// C3: malformed row ([null]) keeps the cached list for gitlab, github (saved + cli) and bitbucket
await check('C3 malformed row keeps cached list for gitlab, github and bitbucket', async () => {
  // 1. GitLab [null]
  {
    let t = T0
    let sendBadRow = false
    const srv = await startServer((rq, rs, u, send) => {
      const gp = u.pathname.replace(/^\/api\/v4/, '')
      if (gp === '/user') return send(200, { username: 'me' })
      if (/\/merge_requests$/.test(gp)) {
        if (sendBadRow) return send(200, [null])
        if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
        return send(200, [
          { iid: 1, project_id: 5, title: 'Good GL 1', author: { username: 'me' }, state: 'opened', web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/1`, references: { full: 'group/proj!1' }, source_branch: 'b1', target_branch: 'main', sha: 's1', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z', reviewers: [], assignees: [], head_pipeline: { status: 'success' } }
        ], { 'x-total': '1' })
      }
      if (/\/approvals$/.test(gp)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
      if (/\/merge_requests\/\d+$/.test(gp)) return send(200, { iid: 1, project_id: 5, head_pipeline: { status: 'success' } })
      if (/^\/projects\/\d+$/.test(gp)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
      if (/protected_branches/.test(gp)) return send(200, [])
      send(200, [])
    })
    const host = `127.0.0.1:${srv.port}`
    const repo = makeRepo('c3-gl', `http://${host}/group/proj.git`, 'gitlab')
    writeCreds([{ origin: `http://${host}`, token: 'TOK_C3_GL' }])
    const w = await startWorker({ storage: new Map(), cacheDir: newCacheDir('c3-gl'), clock: () => t, inboxInterval: 180_000, env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4` } })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 1 && r1.items[0].number === 1, 'gitlab initial load ok')
      sendBadRow = true
      t += 181_000
      const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
      const r2 = await settled
      assert(r2.items.length === 1 && r2.items[0].number === 1 && r2.cache.failed === true, `gitlab [null] must keep cached list with failed=true, got items=${r2.items.length} cache=${JSON.stringify(r2.cache)} errors=${JSON.stringify(r2.errors)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // 2. GitHub saved-login { items: [null] } and CLI [null]
  for (const mode of ['git', 'cli']) {
    let t = T0
    let sendBadRow = false
    const srv = await startServer((rq, rs, u, send) => {
      if (u.pathname === '/user') return send(200, { login: 'me' })
      if (u.pathname === '/search/issues') {
        if (sendBadRow) return send(200, mode === 'cli' ? [null] : { items: [null] })
        return send(200, {
          items: [
            { html_url: 'https://github.com/o/r/pull/7', number: 7, title: 'Good GH 7', repository_url: 'https://api.github.com/repos/o/r', user: { login: 'me' }, updated_at: '2026-12-01T10:00:00Z', state: 'open', draft: false, labels: [], comments: 0, assignees: [] }
          ]
        })
      }
      if (/\/pulls\/7$/.test(u.pathname)) return send(200, { number: 7, head: { sha: 's7' }, statusCheckRollup: [] })
      if (/\/reviews$/.test(u.pathname)) return send(200, [])
      if (/\/check-runs$/.test(u.pathname)) return send(200, { check_runs: [{ status: 'completed', conclusion: 'success' }] })
      if (/\/status$/.test(u.pathname)) return send(200, { statuses: [] })
      if (/^\/repos\/o\/r$/.test(u.pathname)) return send(200, { permissions: { push: true } })
      send(200, [])
    })
    const repo = makeRepo(`c3-gh-${mode}`, 'https://github.com/o/r.git', 'github')
    if (mode === 'git') writeCreds([{ origin: 'https://github.com', token: 'TOK_C3_GH' }])
    else writeCreds()
    const env =
      mode === 'git'
        ? { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
        : { GIT_CONTROL_GH_BIN: FAKE_CLI, FAKE_FORGE_KIND: 'github', FAKE_FORGE_URL: `http://127.0.0.1:${srv.port}`, FAKE_FORGE_CLI_USER: 'me' }
    const w = await startWorker({ storage: new Map(), cacheDir: newCacheDir(`c3-gh-${mode}`), clock: () => t, inboxInterval: 180_000, env })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 1 && r1.items[0].number === 7, `github ${mode} initial load ok`)
      sendBadRow = true
      t += 181_000
      const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
      const r2 = await settled
      assert(r2.items.length === 1 && r2.items[0].number === 7 && r2.cache.failed === true, `github ${mode} [null] must keep cached list with failed=true, got items=${r2.items.length} cache=${JSON.stringify(r2.cache)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // 3. Bitbucket { values: [null] }
  {
    let t = T0
    let sendBadRow = false
    const srv = await startServer((rq, rs, u, send) => {
      const bp = u.pathname.replace(/^\/2\.0/, '')
      if (bp === '/user') return send(200, { uuid: '{me-uuid}', nickname: 'me', display_name: 'me' })
      if (/\/pullrequests$/.test(bp)) {
        if (sendBadRow) return send(200, { values: [null] })
        return send(200, {
          values: [
            { id: 3, title: 'Good BB 3', state: 'OPEN', author: { uuid: '{me-uuid}', nickname: 'me' }, links: { html: { href: 'https://bitbucket.org/ws/r/pull-requests/3' } }, destination: { repository: { full_name: 'ws/r' }, branch: { name: 'main' } }, source: { branch: { name: 'b3' }, commit: { hash: 'h3' } }, updated_on: '2026-12-01T10:00:00Z', created_on: '2026-12-01T10:00:00Z', draft: false, comment_count: 0, reviewers: [], participants: [] }
          ]
        })
      }
      if (/\/statuses$/.test(bp)) return send(200, { values: [{ state: 'SUCCESSFUL' }] })
      if (/\/user\/permissions\//.test(bp)) return send(200, { values: [{ permission: 'write' }] })
      send(200, { values: [] })
    })
    const repo = makeRepo('c3-bb', 'https://bitbucket.org/ws/r.git', 'bitbucket')
    writeCreds([{ origin: 'https://bitbucket.org', token: 'TOK_C3_BB' }])
    const w = await startWorker({ storage: new Map(), cacheDir: newCacheDir('c3-bb'), clock: () => t, inboxInterval: 180_000, env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: `http://127.0.0.1:${srv.port}/2.0`, GITX_BB_RETRY: '10' } })
    try {
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.length === 1 && r1.items[0].number === 3, 'bitbucket initial load ok')
      sendBadRow = true
      t += 181_000
      const { settled } = await w.mod._test.reviewsListSettled(w.orca, repo)
      const r2 = await settled
      assert(r2.items.length === 1 && r2.items[0].number === 3 && r2.cache.failed === true, `bitbucket [null] must keep cached list with failed=true, got items=${r2.items.length} cache=${JSON.stringify(r2.cache)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }
})

// C5: successful approvals read on GitHub (no head commit) does not postpone retry of a failed CI read
await check('C5 successful approvals read does not postpone retry of failed CI read', async () => {
  let t = T0
  let prUpdated = '2026-12-01T10:00:00Z'
  let failCi = false
  let ciConclusion = 'success'
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname
    if (p === '/user') return send(200, { login: 'me' })
    if (p === '/search/issues') {
      return send(200, {
        items: [
          { html_url: 'https://github.com/o/r/pull/1', number: 1, title: 'PR 1', repository_url: 'https://api.github.com/repos/o/r', user: { login: 'me' }, updated_at: prUpdated, state: 'open', draft: false, labels: [], comments: 0, assignees: [] }
        ]
      })
    }
    if (p === '/repos/o/r/pulls/1') {
      if (failCi) return send(500, { message: 'ci unavailable' })
      return send(200, { number: 1, head: { sha: 'sha1' }, state: 'open' })
    }
    if (p === '/repos/o/r/pulls/1/reviews') return send(200, [{ user: { login: 'ann' }, state: 'APPROVED' }])
    if (p === '/repos/o/r/commits/sha1/check-runs') return send(200, { check_runs: [{ status: 'completed', conclusion: ciConclusion }] })
    if (p === '/repos/o/r/commits/sha1/status') return send(200, { statuses: [] })
    if (p === '/repos/o/r') return send(200, { permissions: { push: true } })
    send(200, [])
  })
  const repo = makeRepo('c5', 'https://github.com/o/r.git', 'github')
  writeCreds([{ origin: 'https://github.com', token: 'TOK_C5' }])
  const w = await startWorker({ storage: new Map(), cacheDir: newCacheDir('c5'), clock: () => t, inboxInterval: 180_000, env: { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${srv.port}` } })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items[0].ci === 'passed' && r1.items[0].approvedCount === 1, 'initial load populated CI and approvals')

    // Updated_at moves: approvals succeeds (200), CI fails (500)
    prUpdated = '2026-12-01T10:03:00Z'
    failCi = true
    t += 181_000
    const s2 = await w.mod._test.reviewsListSettled(w.orca, repo)
    await s2.settled

    // 3 minutes later (total 6 min < 15 min CI timeout), updated_at unchanged, CI recovers with failure:
    // CI MUST be requested again, while approvals MUST NOT be requested again!
    failCi = false
    ciConclusion = 'failure'
    srv.resetCounts()
    t += 181_000
    const s3 = await w.mod._test.reviewsListSettled(w.orca, repo)
    const r3 = await s3.settled
    const ciPullReqs = srv.log.filter((x) => x.path === '/repos/o/r/pulls/1').length
    const revReqs = srv.log.filter((x) => x.path === '/repos/o/r/pulls/1/reviews').length
    assert(ciPullReqs === 1 && r3.items[0].ci === 'failed', `failed CI must retry on next refresh (ciPullReqs=${ciPullReqs}, ci=${r3.items[0].ci})`)
    assert(revReqs === 0, `already-succeeded approvals must not be re-requested (revReqs=${revReqs})`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// C6: action reload does not join a pre-action forced list request; runs a fresh request after it ends
await check('C6 action reload runs a fresh request after pre-action forced load', async () => {
  let t = T0
  const openIds = new Set([1, 2])
  let holdPreAction = false
  const heldPreGets = []
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (p === '/user') return send(200, { username: 'me' })
    if (/\/merge_requests$/.test(p)) {
      if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
      // MR 1 appears only in the reviewer_username= list so holding that 1 list keeps 3 of 4 budget slots open for merge
      const isRev = Boolean(u.searchParams.get('reviewer_username'))
      const ids = isRev ? [...openIds] : [...openIds].filter((n) => n !== 1)
      const snapshot = ids.map((n) => ({
        iid: n, project_id: 5, title: `MR ${n}`, author: { username: n === 1 ? 'ann' : 'me' }, state: 'opened',
        web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/${n}`,
        references: { full: `group/proj!${n}` }, source_branch: `b${n}`, target_branch: 'main', sha: `s${n}`,
        created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
        reviewers: [{ username: 'me' }], assignees: [], head_pipeline: { status: 'success' }
      }))
      const reply = () => send(200, snapshot, { 'x-total': String(snapshot.length) })
      if (holdPreAction && isRev) {
        heldPreGets.push(reply)
        return
      }
      return reply()
    }
    if (rq.method === 'PUT' && /\/merge_requests\/(\d+)\/merge$/.test(p)) {
      const iid = +p.match(/\/merge_requests\/(\d+)\/merge$/)[1]
      openIds.delete(iid)
      return send(200, { iid, state: 'merged' })
    }
    if (/\/merge_requests\/(\d+)$/.test(p)) {
      const iid = +p.match(/\/merge_requests\/(\d+)$/)[1]
      return send(200, {
        iid, project_id: 5, title: `MR ${iid}`, state: openIds.has(iid) ? 'opened' : 'merged',
        author: { username: 'me' }, source_branch: `b${iid}`, target_branch: 'main', sha: `s${iid}`,
        merge_status: 'can_be_merged', detailed_merge_status: 'mergeable', has_conflicts: false,
        head_pipeline: { status: 'success' }, reviewers: [], assignees: [], labels: []
      })
    }
    if (/\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
    if (/^\/projects\/5$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
    if (/protected_branches/.test(p)) return send(200, [])
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('c6', `http://${host}/group/proj.git`, 'gitlab')
  writeCreds([{ origin: `http://${host}`, token: 'TOK_C6' }])
  const w = await startWorker({ storage: new Map(), cacheDir: newCacheDir('c6'), clock: () => t, inboxInterval: 180_000, env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4` } })
  try {
    const r1 = await w.handlers['reviews.list']({ repo })
    assert(r1.items.length === 2, 'initial load has MR 1 and MR 2')

    // Start a pre-action forced load; server captures [MR 1, MR 2] and holds the reply
    holdPreAction = true
    const preFresh = w.handlers['reviews.list']({ repo, fresh: true })
    const waitPre = Date.now() + 2000
    while (heldPreGets.length === 0 && Date.now() < waitPre) await new Promise((r) => setTimeout(r, 15))
    assert(heldPreGets.length > 0, 'pre-action forced list GET should be held at server')

    // Release holding for future requests while keeping the pre-action responses held
    holdPreAction = false

    // Merge MR 1 while pre-action forced GET is still in flight -> MR 1 is now merged on server
    const mr1 = r1.items.find((x) => x.number === 1)
    const mergeRes = await w.handlers['reviews.act']({ ...mr1, action: 'merge' })
    assert(mergeRes?.ok === true, 'merge succeeded')

    // Wait briefly so scheduleRefreshHost reaches listRead while pre-action forced GET is STILL in flight
    await new Promise((r) => setTimeout(r, 60))

    // Now release the stale pre-action forced GETs (carrying MR 1 still open!)
    for (const fn of heldPreGets.splice(0)) fn()
    await preFresh

    // Wait for the post-action reload to finish; cached reviews.list must NOT keep MR 1 open!
    const deadline = Date.now() + 2000
    let cachedAfter = null
    while (Date.now() < deadline) {
      cachedAfter = await w.handlers['reviews.list']({ repo })
      if (!cachedAfter.items.some((x) => x.number === 1)) break
      await new Promise((r) => setTimeout(r, 30))
    }
    assert(
      cachedAfter && !cachedAfter.items.some((x) => x.number === 1) && cachedAfter.items.some((x) => x.number === 2),
      `merged MR 1 must not stay open in cache after pre-action forced load overlapped action, got ${JSON.stringify(cachedAfter?.items?.map((x) => x.number))}`
    )
  } finally {
    holdPreAction = false
    for (const fn of heldPreGets.splice(0)) fn()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// C7: timer poll decides due from attempt start time even when response delay exceeds the old 5s / 35% margin
await check('C7 poll due test uses attempt start time when response delay exceeds margin', async () => {
  // Part 1: 180s interval, 10s simulated response delay (> old 5s margin); entry.at stays arrival time; next tick at start + 180s refreshes
  {
    let t = T0
    let holdLists = false
    const held = []
    const srv = await startServer((rq, rs, u, send) => {
      const gp = u.pathname.replace(/^\/api\/v4/, '')
      if (gp === '/user') return send(200, { username: 'me' })
      if (/\/merge_requests$/.test(gp)) {
        const reply = () => send(200, [], { 'x-total': '0' })
        if (holdLists) {
          held.push(reply)
          return
        }
        return reply()
      }
      send(200, [])
    })
    const host = `127.0.0.1:${srv.port}`
    const repo = makeRepo('c7-sim', `http://${host}/group/proj.git`, 'gitlab')
    writeCreds([{ origin: `http://${host}`, token: 'TOK_C7_1' }])
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]
    const w = await startWorker({ storage: new Map(), cacheDir: newCacheDir('c7-sim'), clock: () => t, workspaces, withStatusBar: true, inboxInterval: 180_000, env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://${host}/api/v4` } })
    try {
      await w.mod._test.tick()

      // Second tick at T0 + 180s: list attempts start at T0 + 180s, answer 10s later at T0 + 190s (> old 5s margin)
      t = T0 + 180_000
      holdLists = true
      const tick2 = w.mod._test.tick()
      const waitH = Date.now() + 2000
      while (held.length < 3 && Date.now() < waitH) await new Promise((r) => setTimeout(r, 15))
      assert(held.length >= 3, `expected list requests held, got ${held.length}`)
      t = T0 + 190_000
      holdLists = false
      for (const fn of held.splice(0)) fn()
      await tick2

      // Verify stored list entry.at (shown to person) stayed the arrival time T0 + 190_000
      const ctx = await w.mod._test.ctxFor({ kind: 'gitlab', host, protocol: 'http' }, null, 'git')
      const revKey = JSON.stringify([ctx.exec, ctx.host, ctx.who, 'list', 'gitlab:open:reviewer'])
      const revEntry = w.mod._test.cache.get(revKey)
      assert(revEntry && revEntry.at === T0 + 190_000, `expected entry.at to be arrival time ${T0 + 190_000}, got ${revEntry?.at}`)

      // Advance to T0 + 360s (180s after attempt start T0 + 180s, only 170s after arrival T0 + 190s): next poll tick MUST refresh
      srv.resetCounts()
      t = T0 + 360_000
      await w.mod._test.tick()
      const revCalls = srv.log.filter((x) => x.path.includes('/merge_requests') && x.query.includes('reviewer_username=')).length
      assert(revCalls >= 1, `expected poll at start+180s after 10s response delay to refresh, got ${revCalls} requests`)
    } finally {
      holdLists = false
      for (const fn of held.splice(0)) fn()
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // Part 2: real timer poll (200ms interval) with 95ms response delay (> old 35% = 70ms margin) does not drop to half rate
  {
    const srv = createForgeServer('gitlab', { items: 1 })
    srv.state.delayMs = 95
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo('c7-real', remoteUrl, 'gitlab')
    writeCreds([{ origin, token: 'TOK_C7_2' }])
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]
    const w = await startWorker({ storage: new Map(), cacheDir: newCacheDir('c7-real'), workspaces, withStatusBar: true, inboxInterval: 200, env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase } })
    try {
      await new Promise((r) => setTimeout(r, 2200))
      const revCalls = srv.log.filter((x) => x.path.includes('/merge_requests') && x.query.includes('reviewer_username=')).length
      assert(revCalls >= 7, `expected >= 7 rounds in 2.2s with 200ms interval and 95ms delay (half rate ~5 fails), got ${revCalls}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }
})

// X4: detail fetches with a ctx use only ctx.via and never fall back to another sign-in path
await check('X4 detail fetch with ctx never falls back to saved Git login when CLI disappears', async () => {
  let t = T0
  let cliAuthed = true
  let holdSearch = true
  const heldSearches = []
  let onSearchHeld = null
  const searchHeld = new Promise((r) => (onSearchHeld = r))
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname === '/__hold-auth') return send(cliAuthed ? 200 : 401, { ok: cliAuthed })
    const auth = String(rq.headers.authorization || '')
    if (u.pathname === '/user') return send(200, { login: auth.includes('TOK_BOB_X4') ? 'bob' : 'ana' })
    if (u.pathname === '/search/issues') {
      const reply = () => {
        const isMerged = /is:merged/i.test(u.searchParams.get('q') || '')
        if (isMerged) return send(200, { items: [] })
        send(200, {
          items: [
            {
              html_url: 'https://github.com/o/r/pull/42',
              number: 42,
              title: 'Ana PR 42',
              repository_url: 'https://api.github.com/repos/o/r',
              user: { login: 'ana' },
              updated_at: '2026-12-01T10:00:00Z',
              state: 'open',
              draft: false,
              labels: [],
              comments: 0,
              assignees: []
            }
          ]
        })
      }
      if (holdSearch) {
        heldSearches.push(reply)
        onSearchHeld?.()
        onSearchHeld = null
        return
      }
      return reply()
    }
    if (u.pathname === '/repos/o/r/pulls/42') return send(200, { number: 42, head: { sha: 'sha42' }, statusCheckRollup: [{ conclusion: 'SUCCESS', completedAt: '2026-12-01T10:01:00Z' }] })
    if (u.pathname === '/repos/o/r/commits/sha42/check-runs') return send(200, { check_runs: [{ conclusion: 'success', completed_at: '2026-12-01T10:01:00Z' }] })
    if (u.pathname === '/repos/o/r/commits/sha42/status') return send(200, { statuses: [] })
    if (u.pathname === '/repos/o/r/pulls/42/reviews') return send(200, [{ user: { login: 'bob' }, state: 'APPROVED' }])
    if (u.pathname === '/repos/o/r') return send(200, { permissions: { push: true } })
    send(200, [])
  })
  const repo = makeRepo('x4', 'https://github.com/o/r.git', 'github')
  writeCreds([{ origin: 'https://github.com', user: 'bob', token: 'TOK_BOB_X4' }])
  const userFile = path.join(W, 'x4-gh-user.txt')
  fs.writeFileSync(userFile, 'ana\n')
  const cacheDir = newCacheDir('x4')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: {
      GITX_API_BASE: `http://127.0.0.1:${srv.port}`,
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: `http://127.0.0.1:${srv.port}`,
      FAKE_FORGE_CLI_USER_FILE: userFile,
      FAKE_FORGE_CLI_HOLD_AUTH: `http://127.0.0.1:${srv.port}/__hold-auth`
    }
  })
  let holdTimer = null
  try {
    const listP = w.handlers['reviews.list']({ repo })
    await Promise.race([
      searchHeld,
      new Promise((_, rej) => {
        holdTimer = setTimeout(() => rej(new Error('timed out waiting for held list request')), 5000)
      })
    ])
    clearTimeout(holdTimer)
    holdTimer = null

    // CLI login disappears before details are fetched (past toolMemo TTL so cliSignedIn re-checks)
    cliAuthed = false
    t += 61_000
    holdSearch = false
    for (const fn of heldSearches.splice(0)) fn()

    await listP

    const bobReqs = srv.log.filter((x) => String(x.headers.authorization || '').includes('TOK_BOB_X4'))
    assert(bobReqs.length === 0, `expected 0 detail requests with B's token, got ${bobReqs.length}: ${JSON.stringify(bobReqs.map((x) => x.path))}`)

    const mrKeyA = JSON.stringify(['local', 'github.com', 'cli:ana', 'mr', 'https://github.com/o/r/pull/42'])
    const permKeyA = JSON.stringify(['local', 'github.com', 'cli:ana', 'perm', 'o/r'])
    const mrRec = w.mod._test.cache.get(mrKeyA)
    const permRec = w.mod._test.cache.get(permKeyA)
    assert(mrRec === null, `expected nothing stored under A's mr key, got ${JSON.stringify(mrRec)}`)
    assert(permRec === null, `expected nothing stored under A's perm key, got ${JSON.stringify(permRec)}`)

    const h = { kind: 'github', host: 'github.com', protocol: 'https', path: 'o/r' }
    const ctxB = await w.mod._test.ctxFor(h, null, 'git')
    const ctxA = await w.mod._test.ctxFor(h, null, 'cli')
    assert(ctxB && !w.mod._test.hostBlocked(ctxB), 'B login must not be blocked')
    assert(ctxA && !w.mod._test.hostBlocked(ctxA), 'A login must not be blocked')
  } finally {
    if (holdTimer) clearTimeout(holdTimer)
    holdSearch = false
    for (const fn of heldSearches.splice(0)) fn()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// W2: half-failed GitHub CI read (check-runs 500, status success) keeps running state, raises no notification, stays due
await check('W2 half-failed GitHub CI keeps running state, raises no notification, and retries next interval', async () => {
  let t = T0
  let checkRunsMode = 'running' // 'running' | '500'
  let statusState = 'success'
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname
    if (p === '/user') return send(200, { login: 'me' })
    if (p === '/search/issues') {
      if (/is:merged/i.test(u.searchParams.get('q') || '')) return send(200, { items: [] })
      return send(200, {
        items: [
          {
            html_url: 'https://github.com/o/r/pull/1',
            number: 1,
            title: 'PR with running CI',
            repository_url: 'https://api.github.com/repos/o/r',
            user: { login: 'me' },
            updated_at: '2026-12-01T10:00:00Z',
            state: 'open',
            draft: false,
            labels: [],
            comments: 0,
            assignees: []
          }
        ]
      })
    }
    if (p === '/repos/o/r/pulls/1') return send(200, { number: 1, head: { sha: 'sha1' } })
    if (p === '/repos/o/r/pulls/1/reviews') return send(200, [])
    if (p === '/repos/o/r') return send(200, { permissions: { push: true } })
    if (p === '/repos/o/r/commits/sha1/check-runs') {
      if (checkRunsMode === '500') return send(500, { message: 'boom' })
      return send(200, { check_runs: [{ status: 'in_progress', conclusion: null }] })
    }
    if (p === '/repos/o/r/commits/sha1/status') {
      return send(200, { statuses: [{ state: statusState, updated_at: new Date(t).toISOString() }] })
    }
    send(200, [])
  })
  const repo = makeRepo('w2', 'https://github.com/o/r.git', 'github')
  writeCreds([{ origin: 'https://github.com', user: 'me', token: 'TOK_W2' }])
  const cacheDir = newCacheDir('w2')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    workspaces: [{ path: repo }],
    withStatusBar: true,
    withNotifications: true,
    env: { GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
  })
  try {
    // Initial poll learns PR #1 with running CI
    await w.mod._test.tick()
    const r1 = await w.handlers['reviews.list']({ repo })
    const it1 = r1.items.find((x) => x.number === 1)
    assert(it1?.ci === 'running', `expected initial ci=running, got ${JSON.stringify(it1?.ci)}`)
    assert(w.notifications.length === 0, `expected 0 initial notifications, got ${JSON.stringify(w.notifications)}`)

    // Next refresh: check-runs returns 500, status returns success -> must NOT turn into passed
    checkRunsMode = '500'
    t += 180_000
    srv.log.length = 0
    await w.mod._test.tick()
    const r2 = await w.handlers['reviews.list']({ repo })
    const it2 = r2.items.find((x) => x.number === 1)
    assert(it2?.ci === 'running', `half-failed CI must keep ci=running, got ${JSON.stringify(it2?.ci)}`)
    assert(w.notifications.length === 0, `half-failed CI must not raise a notification, got ${JSON.stringify(w.notifications)}`)

    // Next interval (< 15 min): detail must still be due and asked again
    t += 180_000
    srv.log.length = 0
    await w.mod._test.tick()
    const retriedChecks = srv.log.filter((x) => x.path === '/repos/o/r/commits/sha1/check-runs')
    assert(retriedChecks.length >= 1, `expected check-runs to be retried on next interval, got ${retriedChecks.length}`)

    // Answering half decides failure on its own -> may be used even when the other half fails
    statusState = 'failure'
    t += 180_000
    srv.log.length = 0
    await w.mod._test.tick()
    const r4 = await w.handlers['reviews.list']({ repo })
    const it4 = r4.items.find((x) => x.number === 1)
    assert(it4?.ci === 'failed', `failing status alone must decide ci=failed, got ${JSON.stringify(it4?.ci)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// F3: permanent 403 (non-limit) or 404 lets the answering half decide on HTTP and gh CLI paths; transient 500 stays unknown
await check('F3 GitHub CI permanent 403/404 lets answering half decide while 500 stays unknown (HTTP and gh)', async () => {
  // Part 1: HTTP path (reviews.list / reviewCi)
  {
    let t = T0
    let checkRunsMode = 'running' // 'running' | '500' | '403' | '404'
    const srv = await startServer((rq, rs, u, send) => {
      const p = u.pathname
      if (p === '/user') return send(200, { login: 'me' })
      if (p === '/search/issues') {
        if (/is:merged/i.test(u.searchParams.get('q') || '')) return send(200, { items: [] })
        return send(200, {
          items: [
            {
              html_url: 'https://github.com/o/r/pull/1',
              number: 1,
              title: 'PR with restricted token',
              repository_url: 'https://api.github.com/repos/o/r',
              user: { login: 'me' },
              updated_at: '2026-12-01T10:00:00Z',
              state: 'open',
              draft: false,
              labels: [],
              comments: 0,
              assignees: []
            }
          ]
        })
      }
      if (p === '/repos/o/r/pulls/1') return send(200, { number: 1, head: { sha: 'sha1' } })
      if (p === '/repos/o/r/pulls/1/reviews') return send(200, [])
      if (p === '/repos/o/r') return send(200, { permissions: { push: true } })
      if (p === '/repos/o/r/commits/sha1/check-runs') {
        if (checkRunsMode === '500') return send(500, { message: 'internal error' })
        if (checkRunsMode === '403') return send(403, { message: 'Resource not accessible by integration' })
        if (checkRunsMode === '404') return send(404, { message: 'Not Found' })
        return send(200, { check_runs: [{ status: 'in_progress', conclusion: null }] })
      }
      if (p === '/repos/o/r/commits/sha1/status') {
        return send(200, { statuses: [{ state: 'success', updated_at: new Date(t).toISOString() }] })
      }
      send(200, [])
    })
    const repo = makeRepo('f3-http', 'https://github.com/o/r.git', 'github')
    writeCreds([{ origin: 'https://github.com', user: 'me', token: 'TOK_F3_HTTP' }])
    const w = await startWorker({
      cacheDir: newCacheDir('f3-http'),
      clock: () => t,
      inboxInterval: 180_000,
      workspaces: [{ path: repo }],
      withStatusBar: true,
      env: { GITX_API_BASE: `http://127.0.0.1:${srv.port}` }
    })
    try {
      await w.mod._test.tick()
      const r1 = await w.handlers['reviews.list']({ repo })
      assert(r1.items.find((x) => x.number === 1)?.ci === 'running', 'F3 HTTP: starts running')

      // 500 stays unknown (keeps running)
      checkRunsMode = '500'
      t += 180_000
      await w.mod._test.tick()
      const r500 = await w.handlers['reviews.list']({ repo })
      assert(r500.items.find((x) => x.number === 1)?.ci === 'running', `F3 HTTP: 500 must keep running, got ${r500.items.find((x) => x.number === 1)?.ci}`)

      // Permanent 403 (not rate limit) lets statuses=success decide -> passed, and does not keep re-asking every interval
      checkRunsMode = '403'
      t += 180_000
      await w.mod._test.tick()
      const r403 = await w.handlers['reviews.list']({ repo })
      assert(r403.items.find((x) => x.number === 1)?.ci === 'passed', `F3 HTTP: permanent 403 must show passed, got ${r403.items.find((x) => x.number === 1)?.ci}`)

      t += 180_000
      srv.log.length = 0
      await w.mod._test.tick()
      assert(
        srv.log.filter((x) => x.path === '/repos/o/r/commits/sha1/check-runs').length === 0,
        'F3 HTTP: finished CI decided after 403 must not re-ask before 15m'
      )

      // Permanent 404 after 15m recheck also lets statuses=success decide -> passed
      checkRunsMode = '404'
      t += 15 * 60_000
      await w.mod._test.tick()
      const r404 = await w.handlers['reviews.list']({ repo })
      assert(r404.items.find((x) => x.number === 1)?.ci === 'passed', `F3 HTTP: permanent 404 must show passed, got ${r404.items.find((x) => x.number === 1)?.ci}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // Part 2: gh CLI branch via ciStatus with fake CLI
  {
    let t = T0
    let checkRunsStatus = 500
    let statusBody = ['success']
    const srv = await startServer((rq, rs, u, send) => {
      if (u.pathname.endsWith('/check-runs')) {
        if (checkRunsStatus === 500) return send(500, { message: 'boom' })
        if (checkRunsStatus === 403) return send(403, { message: 'Resource not accessible by integration' })
        return send(200, [])
      }
      if (u.pathname.endsWith('/status')) return send(200, statusBody)
      send(200, [])
    })
    const repo = makeRepo('f3-gh', 'https://github.com/o/r.git', 'github')
    writeCreds()
    const w = await startWorker({
      cacheOff: true,
      clock: () => t,
      env: {
        GIT_CONTROL_GH_BIN: FAKE_CLI,
        FAKE_FORGE_KIND: 'github',
        FAKE_FORGE_URL: `http://127.0.0.1:${srv.port}`,
        FAKE_FORGE_CLI_USER: 'me'
      }
    })
    try {
      // 500 on check-runs + success on status -> unknown (state: null, reason: 'gh')
      const c500 = await w.handlers.git({ op: 'ciStatus', repo })
      assert(c500.state === null && c500.reason === 'gh', `F3 gh: 500 + success must be unknown, got ${JSON.stringify(c500)}`)

      // Permanent 403 on check-runs + success on status -> passed
      t += 50_000
      checkRunsStatus = 403
      const c403 = await w.handlers.git({ op: 'ciStatus', repo })
      assert(c403.state === 'passed', `F3 gh: 403 + success must be passed, got ${JSON.stringify(c403)}`)

      // 500 on check-runs + failure on status -> failed (answering half decides failure)
      t += 50_000
      checkRunsStatus = 500
      statusBody = ['failure']
      const cFail = await w.handlers.git({ op: 'ciStatus', repo })
      assert(cFail.state === 'failed', `F3 gh: 500 + failure must be failed, got ${JSON.stringify(cFail)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }
})

// S3: a hold starting or ending on a service host raises reviews.changed for remote machines with an inbox for that host
await check('S3 hold start and end raise reviews.changed for remote machine inbox', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const localRepo = makeRepo('s3-local', remoteUrl, 'gitlab')
  const remoteRepo = makeRepo('s3-remote', remoteUrl, 'gitlab')
  const homeA = path.join(W, 's3-remote-home-a')
  fs.mkdirSync(homeA, { recursive: true })
  writeCreds([{ origin, token: 'TOK_S3_LOCAL' }])
  writeCreds([{ origin, token: 'TOK_S3_REMOTE' }], path.join(homeA, '.gitconfig'))
  const cacheDir = newCacheDir('s3')
  const storage = new Map()
  const waiters = []
  const awaitPost = (pred, label, ms = 1500) => {
    const hit = w.posts.find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error(`timed out waiting for ${label}; saw ${JSON.stringify(w.posts)}`))
      }, ms)
      const entry = { pred, resolve: (p) => (clearTimeout(timer), resolve(p)) }
      waiters.push(entry)
    })
  }
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    onPost: (name, data) => {
      const ev = { name, data }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(ev)) {
          const entry = waiters.splice(i, 1)[0]
          entry.resolve(ev)
        }
      }
    },
    env: {
      GITX_API_KIND: 'gitlab',
      GITX_API_BASE: apiBase,
      FAKE_SSH_HOMES: JSON.stringify({ serverA: homeA }),
      FAKE_ORCA_ENVS: JSON.stringify([])
    }
  })
  try {
    await w.handlers['reviews.list']({ repo: `ssh://serverA${remoteRepo}` })
    await w.handlers['reviews.list']({ repo: localRepo })
    await awaitPost((p) => p.name === 'reviews.changed' && p.data?.host === 'serverA', 'initial serverA post')
    await awaitPost((p) => p.name === 'reviews.changed' && !p.data?.host, 'initial desktop post')

    // Trigger hold on the shared service host from a desktop request
    w.posts.length = 0
    srv.state.limitList = true
    await w.handlers['reviews.list']({ repo: localRepo, fresh: true })
    await awaitPost((p) => p.name === 'reviews.changed' && !p.data?.host, 'desktop hold start post')
    await awaitPost((p) => p.name === 'reviews.changed' && p.data?.host === 'serverA', 'serverA hold start post')

    // Hold expires -> budget._tick() ends hold -> serverA must be notified too
    w.posts.length = 0
    t += 46_000
    w.mod._test.budget._tick()
    await awaitPost((p) => p.name === 'reviews.changed' && !p.data?.host, 'desktop hold end post')
    await awaitPost((p) => p.name === 'reviews.changed' && p.data?.host === 'serverA', 'serverA hold end post')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

function createTimerTracker() {
  const origSet = globalThis.setTimeout
  const origClear = globalThis.clearTimeout
  const active = new Map()
  const restore = () => {
    globalThis.setTimeout = origSet
    globalThis.clearTimeout = origClear
  }
  globalThis.setTimeout = (fn, ms, ...args) => {
    const delay = Number(ms) || 0
    if (delay > 500) return origSet(fn, ms, ...args)
    let finish
    const done = new Promise((r) => (finish = r))
    let id
    id = origSet(
      async (...a) => {
        try {
          await fn(...a)
        } finally {
          active.delete(id)
          finish()
        }
      },
      ms,
      ...args
    )
    active.set(id, { done, finish })
    return id
  }
  globalThis.clearTimeout = (id) => {
    const entry = active.get(id)
    if (entry) {
      active.delete(id)
      entry.finish()
    }
    return origClear(id)
  }
  const flush = async (label = 'scheduled timers', deadlineMs = 2000) => {
    const end = Date.now() + deadlineMs
    while (true) {
      await new Promise((r) => setImmediate(r))
      const pending = [...active.values()].map((e) => e.done)
      if (!pending.length) return
      const left = end - Date.now()
      if (left <= 0) throw new Error(`timed out flushing ${label}`)
      await new Promise((resolve, reject) => {
        const t = origSet(() => reject(new Error(`timed out flushing ${label}`)), left)
        Promise.all(pending).then(() => (origClear(t), resolve()))
      })
    }
  }
  return { flush, restore }
}

// G3: loadViaHints drops old bare-host keys and one hold raises one post for that machine
await check('G3 loadViaHints drops old bare-host keys and one hold raises one post for that machine', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const localRepo = makeRepo('g3-local', remoteUrl, 'gitlab')
  const remoteRepo = makeRepo('g3-remote', remoteUrl, 'gitlab')
  const homeA = path.join(W, 'g3-remote-home-a')
  fs.mkdirSync(homeA, { recursive: true })
  writeCreds([{ origin, token: 'TOK_G3_LOCAL' }])
  writeCreds([{ origin, token: 'TOK_G3_REMOTE' }], path.join(homeA, '.gitconfig'))
  const cacheDir = newCacheDir('g3')
  const oldKey = `serverA|${host}`
  const localKey = `local|${host}`
  const storage = new Map([['via', { [oldKey]: 'git', [localKey]: 'git' }]])
  const waiters = []
  const awaitPost = (pred, label, ms = 1500) => {
    const hit = w.posts.find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error(`timed out waiting for ${label}; saw ${JSON.stringify(w.posts)}`))
      }, ms)
      const entry = { pred, resolve: (p) => (clearTimeout(timer), resolve(p)) }
      waiters.push(entry)
    })
  }
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    onPost: (name, data) => {
      const ev = { name, data }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(ev)) {
          const entry = waiters.splice(i, 1)[0]
          entry.resolve(ev)
        }
      }
    },
    env: {
      GITX_API_KIND: 'gitlab',
      GITX_API_BASE: apiBase,
      FAKE_SSH_HOMES: JSON.stringify({ serverA: homeA }),
      FAKE_ORCA_ENVS: JSON.stringify([])
    }
  })
  const timers = createTimerTracker()
  try {
    const viaAfterLoad = storage.get('via') || {}
    const oldKeyDroppedAtLoad = !(oldKey in viaAfterLoad) && viaAfterLoad[localKey] === 'git'

    await w.handlers['reviews.list']({ repo: `ssh://serverA${remoteRepo}` })
    await w.handlers['reviews.list']({ repo: localRepo })
    await awaitPost((p) => p.name === 'reviews.changed' && p.data?.host === 'serverA', 'initial serverA post')
    await awaitPost((p) => p.name === 'reviews.changed' && !p.data?.host, 'initial desktop post')
    await timers.flush('G3 initial posts')

    w.posts.length = 0
    srv.state.limitList = true
    await w.handlers['reviews.list']({ repo: localRepo, fresh: true })
    await awaitPost((p) => p.name === 'reviews.changed' && p.data?.host === 'serverA', 'serverA hold start post')
    await timers.flush('G3 hold start posts')

    const serverAPosts = w.posts.filter((p) => p.name === 'reviews.changed' && p.data?.host === 'serverA')
    const viaAfterHold = storage.get('via') || {}
    assert(
      oldKeyDroppedAtLoad && !(oldKey in viaAfterHold) && viaAfterHold[`ssh:serverA|${host}`] === 'git' && serverAPosts.length === 1,
      `expected old via key dropped and 1 serverA hold post; oldKeyDroppedAtLoad=${oldKeyDroppedAtLoad}, via=${JSON.stringify(viaAfterHold)}, serverAPosts=${JSON.stringify(serverAPosts)}`
    )
  } finally {
    timers.restore()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// S4: an unchanged refresh of a copy older than 2x interval posts reviews.changed once; an ordinary unchanged refresh posts nothing
await check('S4 stale unchanged refresh posts reviews.changed once while ordinary unchanged refresh posts nothing', async () => {
  let t = T0
  const srv = createForgeServer('gitlab', { items: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('s4-age', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_S4_AGE' }])
  const cacheDir = newCacheDir('s4-age')
  const storage = new Map()
  const waiters = []
  const MAX_ROUNDS = 5
  let answerPosts = false
  let panelReads = 0
  let lastPanelRead = null
  let pendingRead = Promise.resolve()
  const awaitPost = (pred, label, ms = 1500) => {
    const hit = w.posts.find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error(`timed out waiting for ${label}; saw ${JSON.stringify(w.posts)}`))
      }, ms)
      const entry = { pred, resolve: (p) => (clearTimeout(timer), resolve(p)) }
      waiters.push(entry)
    })
  }
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    onPost: (name, data) => {
      const ev = { name, data }
      if (answerPosts && name === 'reviews.changed' && panelReads < MAX_ROUNDS) {
        panelReads++
        pendingRead = pendingRead.then(() =>
          w.handlers['reviews.list']({ repo }).then(
            (r) => (lastPanelRead = r),
            () => {}
          )
        )
      }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(ev)) {
          const entry = waiters.splice(i, 1)[0]
          entry.resolve(ev)
        }
      }
    },
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  const timers = createTimerTracker()
  try {
    const r0 = await w.handlers['reviews.list']({ repo })
    assert(r0.items.length === 2, `expected 2 initial items, got ${r0.items.length}`)
    await awaitPost((p) => p.name === 'reviews.changed', 'initial cold load post')
    await timers.flush('S4 initial cold load')

    // Case 1: cached copy is 15h old (> 2 * 3m interval); unchanged refresh succeeds -> posts reviews.changed once even as panel answers every post
    w.posts.length = 0
    panelReads = 0
    lastPanelRead = null
    answerPosts = true
    t += 15 * 3600_000
    const s1 = await w.mod._test.reviewsListSettled(w.orca, repo)
    assert(s1.answer.cache.fromCache === true, 'expected stale answer from cache')
    assert(t - s1.answer.cache.at > 2 * s1.answer.cache.interval, 'expected stale answer older than 2x interval')
    const afterStale = await s1.settled
    assert(afterStale.cache.at === t, `expected cache.at updated to ${t}, got ${afterStale.cache.at}`)
    await awaitPost((p) => p.name === 'reviews.changed', 'stale unchanged refresh post')
    for (let round = 0; round < MAX_ROUNDS; round++) {
      await pendingRead
      await timers.flush(`S4 stale round ${round + 1}`)
      if (w.posts.filter((p) => p.name === 'reviews.changed').length === panelReads) break
    }
    await pendingRead
    await timers.flush('S4 stale final flush')
    const stalePosts = w.posts.filter((p) => p.name === 'reviews.changed')
    assert(
      stalePosts.length === 1 && panelReads === 1 && lastPanelRead?.cache?.at === t,
      `expected 1 reviews.changed and 1 fresh panel read after stale unchanged refresh, got posts=${stalePosts.length}, reads=${panelReads}, at=${lastPanelRead?.cache?.at}`
    )

    // Case 2: ordinary unchanged refresh (3m1s <= 2 * 3m interval) -> posts nothing
    w.posts.length = 0
    panelReads = 0
    t += 181_000
    const s2 = await w.mod._test.reviewsListSettled(w.orca, repo)
    assert(s2.answer.cache.fromCache === true, 'expected ordinary answer from cache')
    assert(t - s2.answer.cache.at <= 2 * s2.answer.cache.interval, 'expected ordinary answer within 2x interval')
    const afterOrd = await s2.settled
    assert(afterOrd.cache.at === t, `expected cache.at updated to ${t}, got ${afterOrd.cache.at}`)
    await timers.flush('S4 ordinary unchanged refresh')
    await pendingRead
    const ordPosts = w.posts.filter((p) => p.name === 'reviews.changed')
    assert(ordPosts.length === 0 && panelReads === 0, `expected 0 reviews.changed on ordinary unchanged refresh, got posts=${ordPosts.length}, reads=${panelReads}`)
  } finally {
    answerPosts = false
    timers.restore()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// G5: a stale refresh that already posted a change does not post a second time when another list settles after debounce
await check('G5 stale refresh with changed item does not post a second time when late list settles', async () => {
  let t = T0
  let title = 'MR 1'
  let holdAuthorGate = null
  let onAuthorHeld = null
  const srv = await startServer(async (rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (p === '/user') return send(200, { id: 1, username: 'me' })
    if (p === '/merge_requests') {
      const reviewer = u.searchParams.get('reviewer_username')
      const author = u.searchParams.get('author_username')
      if (author && holdAuthorGate) {
        onAuthorHeld?.()
        await holdAuthorGate
      }
      if (reviewer) {
        return send(200, [
          {
            iid: 1,
            project_id: 42,
            title,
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
            web_url: `http://127.0.0.1:${srv.port}/team/app/-/merge_requests/1`,
            references: { full: 'team/app!1' },
            head_pipeline: { status: 'success' },
            user: { can_merge: true }
          }
        ])
      }
      return send(200, [])
    }
    if (p.endsWith('/approvals')) return send(200, { approvals_required: 0, approved_by: [] })
    if (p.startsWith('/projects/')) {
      if (p.endsWith('/merge_requests')) return send(200, [])
      if (p.endsWith('/protected_branches')) return send(200, [])
      return send(200, { id: 42, permissions: { project_access: { access_level: 40 } } })
    }
    send(200, [])
  })
  const origin = `http://127.0.0.1:${srv.port}`
  const repo = makeRepo('g5-stale-change', `${origin}/team/app.git`, 'gitlab')
  writeCreds([{ origin, token: 'TOK_G5_STALE' }])
  const cacheDir = newCacheDir('g5-stale')
  const storage = new Map()
  const waiters = []
  const awaitPost = (pred, label, ms = 1500) => {
    const hit = w.posts.find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error(`timed out waiting for ${label}; saw ${JSON.stringify(w.posts)}`))
      }, ms)
      const entry = { pred, resolve: (p) => (clearTimeout(timer), resolve(p)) }
      waiters.push(entry)
    })
  }
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    onPost: (name, data) => {
      const ev = { name, data }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(ev)) {
          const entry = waiters.splice(i, 1)[0]
          entry.resolve(ev)
        }
      }
    },
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `${origin}/api/v4` }
  })
  const timers = createTimerTracker()
  let releaseAuthor = null
  try {
    const r0 = await w.handlers['reviews.list']({ repo })
    assert(r0.items.length === 1 && r0.items[0].title === 'MR 1', `expected initial MR 1, got ${JSON.stringify(r0.items)}`)
    await awaitPost((p) => p.name === 'reviews.changed', 'G5 initial post')
    await timers.flush('G5 initial flush')

    w.posts.length = 0
    title = 'MR 1 updated'
    holdAuthorGate = new Promise((r) => (releaseAuthor = r))
    let authorHeldResolve
    const authorHeldP = new Promise((r) => (authorHeldResolve = r))
    onAuthorHeld = authorHeldResolve
    t += 15 * 3600_000

    const s1 = await w.mod._test.reviewsListSettled(w.orca, repo)
    await Promise.race([
      authorHeldP,
      new Promise((_, rej) => setTimeout(() => rej(new Error('timed out waiting for author gate')), 1500))
    ])
    // Wait until reviewer's change post has already fired (past the 100ms debounce) before releasing the late author list
    await awaitPost((p) => p.name === 'reviews.changed', 'G5 first change post before late list settles')
    holdAuthorGate = null
    releaseAuthor()
    releaseAuthor = null

    await s1.settled
    await timers.flush('G5 after late list settles')
    const changePosts = w.posts.filter((p) => p.name === 'reviews.changed')
    assert(changePosts.length === 1, `expected 1 reviews.changed post when change already posted, got ${changePosts.length}`)
  } finally {
    holdAuthorGate = null
    releaseAuthor?.()
    timers.restore()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// T3: due background refresh whose route switches mid-flight must not store the second account's items under the first account's key
await check('T3 background recomposition does not mix accounts when route changes mid-flight', async () => {
  let t = T0
  let cliAuthed = false
  let holdAliceSearch = false
  let aliceSearchGate = null
  let releaseAliceSearch = null
  let onAliceSearchHeld = null
  const reviewsAuthFor202 = []

  const mkPr = (num, title) => ({
    number: num,
    title,
    state: 'open',
    html_url: `https://github.com/o/r/pull/${num}`,
    repository_url: 'https://api.github.com/repos/o/r',
    user: { login: 'author-x' },
    updated_at: new Date(t).toISOString(),
    draft: false,
    labels: [],
    comments: 0,
    assignees: []
  })

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const auth = req.headers.authorization || ''
    const json = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (u.pathname === '/auth-gate') {
      res.writeHead(cliAuthed ? 200 : 401)
      res.end(cliAuthed ? 'ok' : 'no')
      return
    }
    if (u.pathname === '/user') {
      return json(200, { login: auth === 'Bearer TOK_A' ? 'alice' : 'bob' })
    }
    if (u.pathname === '/search/issues') {
      if (auth === 'Bearer TOK_A') {
        const q = u.searchParams.get('q') || ''
        if (holdAliceSearch && aliceSearchGate && q.includes('review-requested:')) {
          onAliceSearchHeld?.()
          await aliceSearchGate
        }
        return json(200, { items: [mkPr(101, 'Alice PR 101')] })
      }
      return json(200, { items: [mkPr(202, 'Bob PR 202')] })
    }
    if (u.pathname === '/repos/o/r/pulls/101/reviews') return json(200, [])
    if (u.pathname === '/repos/o/r/pulls/202/reviews') {
      reviewsAuthFor202.push(auth)
      return json(200, [{ user: { login: 'bob' }, state: 'APPROVED' }])
    }
    if (u.pathname === '/repos/o/r/pulls/101' || u.pathname === '/repos/o/r/pulls/202') {
      const num = u.pathname.endsWith('/101') ? 101 : 202
      return json(200, { number: num, head: { sha: `sha-${num}` }, statusCheckRollup: [] })
    }
    if (/\/commits\/[^/]+\/check-runs$/.test(u.pathname)) return json(200, { check_runs: [] })
    if (/\/commits\/[^/]+\/status$/.test(u.pathname)) return json(200, { state: 'success', statuses: [] })
    if (u.pathname === '/repos/o/r') return json(200, { permissions: { push: true } })
    json(404, { message: 'not found: ' + u.pathname })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${srv.address().port}`
  const repo = makeRepo('t3-mix', 'https://github.com/o/r.git', 'github')
  writeCreds([{ origin: 'https://github.com', token: 'TOK_A' }])
  const storage = new Map()
  const cacheDir = newCacheDir('t3-mix')
  const waiters = []
  const awaitPost = (pred, label, ms = 5000) => {
    const hit = w.posts.find(pred)
    if (hit) return Promise.resolve(hit)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error(`timed out waiting for ${label}; saw ${JSON.stringify(w.posts)}`))
      }, ms)
      const entry = { pred, resolve: (p) => (clearTimeout(timer), resolve(p)) }
      waiters.push(entry)
    })
  }
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    onPost: (name, data) => {
      const ev = { name, data }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(ev)) {
          const entry = waiters.splice(i, 1)[0]
          entry.resolve(ev)
        }
      }
    },
    env: {
      GITX_API_KIND: 'github',
      GITX_API_BASE: origin,
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: origin,
      FAKE_FORGE_CLI_USER: 'bob',
      FAKE_FORGE_CLI_HOLD_AUTH: `${origin}/auth-gate`
    }
  })
  try {
    // 1. Initial load uses saved git login A (alice); gh auth status returns 401 so route is 'git'
    const rA = await w.handlers['reviews.list']({ repo })
    assert(rA.items.length === 1 && rA.items[0].number === 101 && rA.items[0].via === 'git', `expected Alice PR 101 via git, got ${JSON.stringify(rA.items)}`)
    const whoA = await w.mod._test.whoFor({ kind: 'github', host: 'github.com', protocol: 'https' }, 'git', repo)
    assert(whoA, 'expected fingerprint for git login A')
    const keyAForPr202 = JSON.stringify(['local', 'github.com', whoA, 'mr', 'https://github.com/o/r/pull/202'])
    assert(w.mod._test.cache.get(keyAForPr202) === null, 'Alice cache must not hold PR 202 before refresh')

    // 2. Make Alice's cache due (> 180s) and expire cliSignedIn memo (> 60s), enable CLI login B (bob), hold Alice's searches
    t += 200_000
    w.posts.length = 0
    cliAuthed = true
    holdAliceSearch = true
    aliceSearchGate = new Promise((r) => (releaseAliceSearch = r))
    let markHeld
    const aliceSearchHeldP = new Promise((r) => (markHeld = r))
    onAliceSearchHeld = markHeld

    const withDeadline = (p, label, ms = 5000) => {
      let timer
      return Promise.race([
        p,
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error(`timed out waiting for ${label}`)), ms)
        })
      ]).finally(() => clearTimeout(timer))
    }

    const sA = await w.mod._test.reviewsListSettled(w.orca, repo)
    assert(sA.answer.cache.fromCache === true && sA.answer.items[0]?.number === 101, 'due read returned cached Alice inbox')
    await withDeadline(aliceSearchHeldP, 'Alice search hold')
    // Wait for refreshViaHint to detect CLI login B and switch viaHints from 'git' to 'cli'
    await awaitPost(
      (p) => p.name === 'reviews.changed' && storage.get('via')?.['local|github.com'] === 'cli',
      'refreshViaHint route change to cli'
    )
    assert(storage.get('via')?.['local|github.com'] === 'cli', `expected via hint switched to cli, got ${JSON.stringify(storage.get('via'))}`)

    // 3. Load Bob's inbox on the new 'cli' route while Alice's searches are still held
    const rB = await withDeadline(w.handlers['reviews.list']({ repo }), 'Bob reviews.list while Alice searches held')
    assert(rB.items.length === 1 && rB.items[0].number === 202 && rB.items[0].via === 'cli', `expected Bob PR 202 via cli, got ${JSON.stringify(rB.items)}`)
    assert(rB.items[0].myApproved === true, 'Bob approved PR 202')
    assert(w.mod._test.cache.get(keyAForPr202) === null, 'Alice cache must still not hold PR 202 before release')
    reviewsAuthFor202.length = 0

    // 4. Release Alice's held searches and wait for background recomposition + extras to settle
    holdAliceSearch = false
    releaseAliceSearch()
    releaseAliceSearch = null
    await withDeadline(sA.settled, 'Alice background refresh settle')

    const leaked = w.mod._test.cache.get(keyAForPr202)
    assert(leaked === null, `Bob item PR 202 was written under Alice key: ${JSON.stringify(leaked)}`)
    assert(!reviewsAuthFor202.includes('Bearer TOK_A'), `Alice token TOK_A was sent for Bob PR 202 reviews: ${JSON.stringify(reviewsAuthFor202)}`)
  } finally {
    holdAliceSearch = false
    releaseAliceSearch?.()
    await w.mod._test.stop()
    w.restoreEnv()
    await new Promise((r) => srv.close(r))
  }
})

// U3: reviews.list provider account number differs across accounts and stays equal for same account
await check('U3 reviews.list provider account number differs across accounts and equals for same account', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    const auth = rq.headers.authorization || rq.headers['private-token'] || ''
    const user = auth.includes('TOK_U3_B') ? 'bob' : 'alice'
    if (u.pathname === '/api/v4/user') return send(200, { id: user === 'bob' ? 2 : 1, username: user, name: user })
    if (u.pathname.endsWith('/merge_requests')) return send(200, [])
    return send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const origin = `http://${host}`
  const repo = makeRepo('u3-acct', `${origin}/o/r.git`, 'gitlab')
  const cacheDir = newCacheDir('u3-acct')
  const storage = new Map()
  writeCreds([{ origin, token: 'TOK_U3_A', user: 'alice' }])
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    inboxInterval: 180_000,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `${origin}/api/v4` }
  })
  try {
    const h = { kind: 'gitlab', host, hostname: '127.0.0.1', protocol: 'http', path: 'o/r' }
    const whoA = await w.mod._test.whoFor(h, 'git', repo)
    assert(whoA, 'expected who for account A')
    const r1 = await w.handlers['reviews.list']({ repo })
    const p1 = r1.providers.find((x) => x.host === host)
    assert(p1 && typeof p1.account === 'string' && p1.account.length > 0, `expected non-empty string provider.account for A, got ${JSON.stringify(p1)}`)
    const json1 = JSON.stringify(r1)
    assert(!json1.includes(whoA) && !json1.includes('TOK_U3_A'), 'reviews.list must never leak who or token')

    // Same account returns the same account value
    const r2 = await w.handlers['reviews.list']({ repo })
    const p2 = r2.providers.find((x) => x.host === host)
    assert(p2?.account === p1.account, `expected equal provider.account for same account, got ${p1.account} vs ${p2?.account}`)

    // Switch to account B on the same host (expire 10-minute credCache memo)
    writeCreds([{ origin, token: 'TOK_U3_B', user: 'bob' }])
    t += 11 * 60_000
    const whoB = await w.mod._test.whoFor(h, 'git', repo)
    assert(whoB && whoB !== whoA, 'expected different who for account B')
    const r3 = await w.handlers['reviews.list']({ repo })
    const p3 = r3.providers.find((x) => x.host === host)
    assert(p3 && typeof p3.account === 'string' && p3.account.length > 0, `expected non-empty string provider.account for B, got ${JSON.stringify(p3)}`)
    assert(p3.account !== p1.account, `expected different provider.account for B vs A, got ${p1.account} vs ${p3.account}`)
    const json3 = JSON.stringify(r3)
    assert(!json3.includes(whoB) && !json3.includes('TOK_U3_B'), 'reviews.list must never leak who or token for B')

    // Same account B again returns the same value
    const r4 = await w.handlers['reviews.list']({ repo })
    const p4 = r4.providers.find((x) => x.host === host)
    assert(p4?.account === p3.account, `expected equal provider.account for B, got ${p3.account} vs ${p4?.account}`)

    // Switch back to account A within the same worker run -> original value
    writeCreds([{ origin, token: 'TOK_U3_A', user: 'alice' }])
    t += 11 * 60_000
    const r5 = await w.handlers['reviews.list']({ repo })
    const p5 = r5.providers.find((x) => x.host === host)
    assert(p5?.account === p1.account, `expected original provider.account for A after switch back, got ${p1.account} vs ${p5?.account}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// M1: provider account value works with cache off and does not repeat after worker restart (activate)
await check('M1 reviews.list provider account works with cache off and changes across worker restart', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    const auth = rq.headers.authorization || rq.headers['private-token'] || ''
    const user = auth.includes('TOK_M1_B') ? 'bob' : 'alice'
    if (u.pathname === '/api/v4/user') return send(200, { id: user === 'bob' ? 2 : 1, username: user, name: user })
    if (u.pathname.endsWith('/merge_requests')) return send(200, [])
    return send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const origin = `http://${host}`
  const repo = makeRepo('m1-acct', `${origin}/o/r.git`, 'gitlab')
  const h = { kind: 'gitlab', host, hostname: '127.0.0.1', protocol: 'http', path: 'o/r' }
  const env = { GITX_API_KIND: 'gitlab', GITX_API_BASE: `${origin}/api/v4` }
  let run1A
  let run1B

  // Part 1: cache off -> two accounts on the same host give distinct non-empty values
  writeCreds([{ origin, token: 'TOK_M1_A', user: 'alice' }])
  const w1 = await startWorker({ cacheOff: true, clock: () => t, inboxInterval: 180_000, env })
  try {
    const whoA = await w1.mod._test.whoFor(h, 'git', repo)
    const rA1 = await w1.handlers['reviews.list']({ repo })
    const pA1 = rA1.providers.find((x) => x.host === host)
    assert(pA1 && typeof pA1.account === 'string' && pA1.account.length > 0, `expected cache-off account value for A, got ${JSON.stringify(pA1)}`)
    assert(!JSON.stringify(rA1).includes(whoA) && !JSON.stringify(rA1).includes('TOK_M1_A'), 'cache-off reviews.list must not leak who or token for A')
    const rA2 = await w1.handlers['reviews.list']({ repo })
    assert(rA2.providers.find((x) => x.host === host)?.account === pA1.account, 'cache-off same account must stay equal')
    run1A = pA1.account

    writeCreds([{ origin, token: 'TOK_M1_B', user: 'bob' }])
    t += 11 * 60_000
    const whoB = await w1.mod._test.whoFor(h, 'git', repo)
    const rB = await w1.handlers['reviews.list']({ repo })
    const pB = rB.providers.find((x) => x.host === host)
    assert(pB && typeof pB.account === 'string' && pB.account.length > 0, `expected cache-off account value for B, got ${JSON.stringify(pB)}`)
    assert(pB.account !== run1A, `expected different cache-off account values for A vs B, got ${run1A} vs ${pB.account}`)
    assert(!JSON.stringify(rB).includes(whoB) && !JSON.stringify(rB).includes('TOK_M1_B'), 'cache-off reviews.list must not leak who or token for B')
    run1B = pB.account
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Part 2: activate again (same cacheDir/storage and cache off) -> same account gets a value different from every earlier run value
  writeCreds([{ origin, token: 'TOK_M1_A', user: 'alice' }])
  const w2 = await startWorker({ cacheOff: true, clock: () => t, inboxInterval: 180_000, env })
  try {
    const rA2 = await w2.handlers['reviews.list']({ repo })
    const pA2 = rA2.providers.find((x) => x.host === host)
    assert(pA2 && typeof pA2.account === 'string' && pA2.account.length > 0, `expected account value after restart, got ${JSON.stringify(pA2)}`)
    assert(pA2.account !== run1A && pA2.account !== run1B, `account value repeated across activate: run2=${pA2.account} vs run1=${run1A},${run1B}`)
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
  }

  // Part 3: cache on -> restart also gives a value distinct from the previous run
  const cacheDir = newCacheDir('m1-restart')
  const storage = new Map()
  let cachedRun1
  const w3 = await startWorker({ storage, cacheDir, clock: () => t, inboxInterval: 180_000, env })
  try {
    const r1 = await w3.handlers['reviews.list']({ repo })
    cachedRun1 = r1.providers.find((x) => x.host === host)?.account
    assert(typeof cachedRun1 === 'string' && cachedRun1.length > 0, `expected cached run1 account value, got ${JSON.stringify(cachedRun1)}`)
  } finally {
    await w3.mod._test.stop()
    w3.restoreEnv()
  }
  const w4 = await startWorker({ storage, cacheDir, clock: () => t, inboxInterval: 180_000, env })
  try {
    const r2 = await w4.handlers['reviews.list']({ repo })
    const cachedRun2 = r2.providers.find((x) => x.host === host)?.account
    assert(typeof cachedRun2 === 'string' && cachedRun2.length > 0, `expected cached run2 account value, got ${JSON.stringify(cachedRun2)}`)
    assert(cachedRun2 !== cachedRun1 && cachedRun2 !== run1A && cachedRun2 !== run1B, `cached account value repeated across restart: ${cachedRun2} vs ${cachedRun1}`)
  } finally {
    await w4.mod._test.stop()
    w4.restoreEnv()
    await srv.close()
  }
})

console.log(`inbox-cache: ${fails ? `${fails} failed` : 'all passed'}`)
try {
  fs.rmSync(W, { recursive: true, force: true })
} catch {}
process.exit(fails ? 1 : 0)
