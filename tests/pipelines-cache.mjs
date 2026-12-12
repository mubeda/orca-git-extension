// Pipelines cache and background refresh: node tests/pipelines-cache.mjs
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const FAKE_CLI = path.join(ROOT, 'fake-forge-cli.mjs')
const FAKE_SSH = path.join(ROOT, 'fake-ssh.mjs')
const FAKE_ORCA = path.join(ROOT, 'fake-orca.mjs')
const W = fs.mkdtempSync(path.join(os.tmpdir(), 'gitx-pipes-cache-'))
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
  cacheDir,
  cacheOff = false,
  pipeWatch = 200,
  inboxInterval,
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
  if (pipeWatch !== null && pipeWatch !== undefined) setEnv('GITX_PIPE_WATCH', pipeWatch)
  else setEnv('GITX_PIPE_WATCH', undefined)
  if (inboxInterval !== null && inboxInterval !== undefined) setEnv('GITX_INBOX_INTERVAL', inboxInterval)
  else setEnv('GITX_INBOX_INTERVAL', undefined)
  for (const [k, v] of Object.entries(env)) setEnv(k, v)

  const handlers = {}
  const commands = {}
  const posts = []
  const postWaiters = []
  const logs = []
  const orca = {
    panels: {
      handle: (n, f) => (handlers[n] = f),
      post: (name, data) => {
        const msg = { name, data }
        posts.push(msg)
        for (let i = postWaiters.length - 1; i >= 0; i--) {
          if (postWaiters[i].pred(msg)) {
            const w = postWaiters.splice(i, 1)[0]
            w.resolve(msg)
          }
        }
      }
    },
    host: {
      has: (n) => {
        if (n === 'storage.get' || n === 'storage.set') return hasStorage
        if (withStatusBar && (n === 'statusBar.update' || n === 'workspace.list')) return true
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
        if (n === 'settings.get') return { settings: { notifyPullRequests: 'off' } }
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
      posts,
      logs,
      waitForPost: (pred, timeoutMs = 3000) => {
        const hit = posts.find(pred)
        if (hit) return Promise.resolve(hit)
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const idx = postWaiters.indexOf(entry)
            if (idx >= 0) postWaiters.splice(idx, 1)
            reject(new Error('timed out waiting for post'))
          }, timeoutMs)
          const entry = {
            pred,
            resolve: (m) => {
              clearTimeout(timer)
              resolve(m)
            }
          }
          postWaiters.push(entry)
        })
      },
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

const T0 = 1_700_000_000_000

function makePipes(count, { runningCount = 2 } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: 1000 - i,
    uuid: `{00000000-0000-0000-0000-${String(1000 - i).padStart(12, '0')}}`,
    state: i < runningCount ? 'running' : i > 0 && i % 7 === 0 ? 'failed' : 'passed',
    ref: i % 4 ? 'main' : `feature/f${i}`,
    sha: `abc${String(i).padStart(4, '0')}`,
    user: 'ann',
    userName: 'Ann',
    commitTitle: `Commit abc${String(i).padStart(4, '0')}`,
    duration: i < runningCount ? null : 180,
    created: new Date(T0 - i * 600_000).toISOString(),
    updated: new Date(T0 - i * 600_000 + 180_000).toISOString()
  }))
}

function createPipesServer(kind, { count = 50, runningCount = 2 } = {}) {
  const state = {
    pipes: makePipes(count, { runningCount }),
    hold: false,
    held: [],
    holdListOnly: false,
    listStatus: 200,
    listBodyOverride: null,
    listHeaders: {},
    statusByPath: null, // fn(pathname, req) -> { code, body, headers } | null
    actStatus: 200,
    onRequest: null,
    onAction: null
  }
  const reqWaiters = []
  const log = []
  let listRequests = 0

  const isListPath = (p, method) => {
    if (method !== 'GET') return false
    if (kind === 'github') return /^\/repos\/[^/]+\/[^/]+\/actions\/runs$/.test(p)
    if (kind === 'gitlab') return /^\/api\/v4\/projects\/[^/]+\/pipelines$/.test(p)
    if (kind === 'bitbucket') return /^\/2\.0\/repositories\/[^/]+\/[^/]+\/pipelines\/$/.test(p)
    return false
  }

  const notifyWaiters = (entry) => {
    for (let i = reqWaiters.length - 1; i >= 0; i--) {
      if (reqWaiters[i].pred(entry)) {
        const w = reqWaiters.splice(i, 1)[0]
        w.resolve(entry)
      }
    }
  }

  const respond = (rq, rs, u) => {
    const p = u.pathname
    const send = (code, body, headers = {}) => {
      const isStr = typeof body === 'string'
      rs.writeHead(code, { 'Content-Type': isStr ? 'text/plain' : 'application/json', ...headers })
      rs.end(isStr ? body : JSON.stringify(body))
    }

    if (state.statusByPath) {
      const custom = state.statusByPath(p, rq, u)
      if (custom) return send(custom.code, custom.body, custom.headers || {})
    }

    if (isListPath(p, rq.method)) {
      if (state.listStatus !== 200) {
        return send(state.listStatus, state.listBodyOverride ?? { message: `HTTP ${state.listStatus}` }, state.listHeaders)
      }
      if (state.listBodyOverride !== null) {
        return send(200, state.listBodyOverride, state.listHeaders)
      }
      if (kind === 'github') {
        const branch = u.searchParams.get('branch')
        const sha = u.searchParams.get('head_sha')
        let rows = state.pipes
        if (branch) rows = rows.filter((x) => x.ref === branch)
        if (sha) rows = rows.filter((x) => x.sha === sha)
        return send(
          200,
          {
            workflow_runs: rows.map((x) => ({
              id: x.id,
              name: 'CI',
              display_title: x.commitTitle,
              status: x.state === 'running' ? 'in_progress' : x.state === 'pending' ? 'queued' : 'completed',
              conclusion: x.state === 'running' || x.state === 'pending' ? null : x.state === 'failed' ? 'failure' : x.state === 'canceled' ? 'cancelled' : 'success',
              head_branch: x.ref,
              head_sha: x.sha,
              event: 'push',
              actor: { login: x.user },
              run_started_at: x.created,
              created_at: x.created,
              updated_at: x.updated,
              html_url: `https://github.com/o/r/actions/runs/${x.id}`
            }))
          },
          state.listHeaders
        )
      }
      if (kind === 'gitlab') {
        const ref = u.searchParams.get('ref')
        const sha = u.searchParams.get('sha')
        let rows = state.pipes
        if (ref) rows = rows.filter((x) => x.ref === ref)
        if (sha) rows = rows.filter((x) => x.sha === sha)
        const glStatus = (s) => (s === 'passed' ? 'success' : s)
        return send(
          200,
          rows.map((x) => ({
            id: x.id,
            status: glStatus(x.state),
            ref: x.ref,
            sha: x.sha,
            source: 'push',
            created_at: x.created,
            updated_at: x.updated,
            web_url: `https://gitlab.example.test/group/proj/-/pipelines/${x.id}`
          })),
          state.listHeaders
        )
      }
      if (kind === 'bitbucket') {
        const branch = u.searchParams.get('target.branch')
        const sha = u.searchParams.get('target.commit.hash')
        let rows = state.pipes
        if (branch) rows = rows.filter((x) => x.ref === branch)
        if (sha) rows = rows.filter((x) => x.sha === sha)
        const bbState = (s) =>
          s === 'running'
            ? { name: 'IN_PROGRESS' }
            : s === 'pending'
              ? { name: 'PENDING' }
              : { name: 'COMPLETED', result: { name: s === 'failed' ? 'FAILED' : s === 'canceled' ? 'STOPPED' : 'SUCCESSFUL' } }
        return send(
          200,
          {
            values: rows.map((x) => ({
              uuid: x.uuid,
              build_number: x.id,
              state: bbState(x.state),
              target: { type: 'pipeline_ref_target', ref_type: 'branch', ref_name: x.ref, commit: { hash: x.sha } },
              creator: { uuid: '{ann-1}', nickname: x.user, display_name: x.userName },
              trigger: { name: 'PUSH' },
              created_on: x.created,
              completed_on: x.state === 'running' || x.state === 'pending' ? null : x.updated,
              duration_in_seconds: x.duration
            }))
          },
          state.listHeaders
        )
      }
    }

    // Actions (retry / cancel)
    if (rq.method === 'POST') {
      if (state.onAction) state.onAction(p, rq)
      if (state.actStatus !== 200) return send(state.actStatus, { message: `HTTP ${state.actStatus}` })
      return send(201, { ok: true, uuid: '{new-pipe}' })
    }

    // GitLab detail / jobs / commit / job trace
    if (kind === 'gitlab') {
      const gp = p.replace(/^\/api\/v4/, '')
      let m = gp.match(/^\/projects\/[^/]+\/jobs\/(\d+)\/trace$/)
      if (m) {
        return send(200, state.jobLogText || `JOB_LOG_MARKER_SECRET_${m[1]}\n`)
      }
      m = gp.match(/^\/projects\/[^/]+\/pipelines\/(\d+)$/)
      if (m) {
        const x = state.pipes.find((r) => r.id === +m[1]) || state.pipes[0]
        return send(200, {
          id: x.id,
          status: x.state === 'passed' ? 'success' : x.state,
          user: { username: x.user, name: x.userName },
          duration: x.duration,
          finished_at: x.updated,
          name: null,
          tag: false
        })
      }
      m = gp.match(/^\/projects\/[^/]+\/pipelines\/(\d+)\/jobs$/)
      if (m) {
        const x = state.pipes.find((r) => r.id === +m[1]) || state.pipes[0]
        const jStatus = x.state === 'passed' ? 'success' : x.state
        const stageNames = x.stages || ['build', 'test']
        return send(
          200,
          stageNames.map((stage, k) => ({
            id: x.id * 10 + k,
            stage,
            name: stage,
            status: k === stageNames.length - 1 ? jStatus : 'success'
          }))
        )
      }
      m = gp.match(/^\/projects\/[^/]+\/repository\/commits\/([^/]+)$/)
      if (m) {
        const x = state.pipes.find((r) => r.sha === m[1])
        return send(200, { title: x ? x.commitTitle : `Commit ${m[1]}` })
      }
    }

    // Bitbucket detail / steps / commit / step log
    if (kind === 'bitbucket') {
      const bp = p.replace(/^\/2\.0/, '')
      let m = bp.match(/^\/repositories\/[^/]+\/[^/]+\/pipelines\/([^/]+)\/steps\/([^/]+)\/log$/)
      if (m) {
        return send(200, state.jobLogText || `BB_STEP_LOG_MARKER_SECRET_${m[2]}\n`)
      }
      m = bp.match(/^\/repositories\/[^/]+\/[^/]+\/pipelines\/([^/]+)\/steps\/$/)
      if (m) {
        const uuid = decodeURIComponent(m[1])
        const x = state.pipes.find((r) => r.uuid === uuid) || state.pipes[0]
        const stState =
          x.state === 'running'
            ? { name: 'IN_PROGRESS' }
            : { name: 'COMPLETED', result: { name: x.state === 'failed' ? 'FAILED' : 'SUCCESSFUL' } }
        const stepNames = x.stages || ['Build', 'Test']
        return send(200, {
          values: stepNames.map((name, k) => ({
            uuid: `{s${k + 1}}`,
            name,
            state: k === stepNames.length - 1 ? stState : { name: 'COMPLETED', result: { name: 'SUCCESSFUL' } }
          }))
        })
      }
      m = bp.match(/^\/repositories\/[^/]+\/[^/]+\/pipelines\/([^/]+)$/)
      if (m) {
        const uuid = decodeURIComponent(m[1])
        const x = state.pipes.find((r) => r.uuid === uuid) || state.pipes[0]
        return send(200, {
          uuid: x.uuid,
          build_number: x.id,
          target: { type: 'pipeline_ref_target', ref_type: 'branch', ref_name: x.ref, commit: { hash: x.sha } }
        })
      }
      m = bp.match(/^\/repositories\/[^/]+\/[^/]+\/commit\/([^/]+)$/)
      if (m) {
        const x = state.pipes.find((r) => r.sha === m[1])
        return send(200, { message: x ? x.commitTitle : `Commit ${m[1]}` })
      }
    }

    send(404, { message: 'no route ' + p })
  }

  const server = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://127.0.0.1')
    const isList = isListPath(u.pathname, rq.method)
    if (isList) listRequests++
    const entry = { method: rq.method, path: u.pathname, query: u.search, isList, headers: { ...rq.headers } }
    log.push(entry)
    if (state.onRequest) state.onRequest(entry, rq, u)
    notifyWaiters(entry)
    if (state.hold && (!state.holdListOnly || isList)) {
      state.held.push(() => respond(rq, rs, u))
      return
    }
    respond(rq, rs, u)
  })

  let port = 0
  return {
    state,
    log,
    get port() {
      return port
    },
    get listRequests() {
      return listRequests
    },
    get totalRequests() {
      return log.length
    },
    resetCounts() {
      listRequests = 0
      log.length = 0
    },
    releaseAll() {
      state.hold = false
      const q = state.held.splice(0)
      for (const fn of q) fn()
    },
    releaseOne() {
      const fn = state.held.shift()
      if (fn) fn()
    },
    waitForRequest(pred = () => true, timeoutMs = 3000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = reqWaiters.indexOf(w)
          if (idx >= 0) reqWaiters.splice(idx, 1)
          reject(new Error('timed out waiting for server request'))
        }, timeoutMs)
        const w = {
          pred,
          resolve: (e) => {
            clearTimeout(timer)
            resolve(e)
          }
        }
        reqWaiters.push(w)
      })
    },
    listen: () =>
      new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          port = server.address().port
          resolve()
        })
      }),
    close: () =>
      new Promise((resolve) => {
        state.hold = false
        state.held.length = 0
        server.closeAllConnections?.()
        server.close(resolve)
      })
  }
}

function providerEnv(kind, srv, projPath) {
  const host = `127.0.0.1:${srv.port}`
  const origin = `http://${host}`
  const apiBase = kind === 'github' ? origin : kind === 'bitbucket' ? `${origin}/2.0` : `${origin}/api/v4`
  const pp = projPath || (kind === 'github' ? 'o/r' : kind === 'bitbucket' ? 'ws/repo' : 'group/proj')
  const remoteUrl = `${origin}/${pp}.git`
  return { host, origin, apiBase, remoteUrl, projPath: pp }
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

async function settlePipes(w) {
  if (typeof w.mod._test.pipesSettled === 'function') {
    await w.mod._test.pipesSettled()
  }
}

// ==================== Task 5.1: The pipelines list through the cache ====================

// (a) after a restart (gitlab, github, bitbucket)
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`5.1a after a restart (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 50, runningCount: 2 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51a-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51A_${kind}` }])
    const cacheDir = newCacheDir(`51a-${kind}`)
    const storage = new Map()

    const w1 = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items.length === 50, `expected 50 items, got ${r1.items.length}`)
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
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const t0 = Date.now()
      const r2 = await Promise.race([
        w2.handlers.git({ op: 'pipelines', repo, args: { all: true } }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('waited for held server')), 500))
      ])
      const elapsed = Date.now() - t0
      assert(elapsed < 500, `expected answer within 500ms, took ${elapsed}ms`)
      assert(r2.items.length === 50, `expected 50 cached items, got ${r2.items.length}`)
      assert(r2.cache?.fromCache === true, `expected cache.fromCache === true, got ${JSON.stringify(r2.cache)}`)
    } finally {
      srv.releaseAll()
      await settlePipes(w2)
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  })
}

// (b) second surface (gitlab, github)
for (const kind of ['gitlab', 'github']) {
  await check(`5.1b second surface (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 10, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51b-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51B_${kind}` }])
    const cacheDir = newCacheDir(`51b-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      srv.resetCounts()
      // Make entry due, hold list request so both concurrent surfaces overlap
      t += 5000
      srv.state.hold = true
      srv.state.holdListOnly = true
      const reqP = srv.waitForRequest((e) => e.isList)
      reqP.catch(() => {})
      const [r1, r2] = await Promise.race([
        Promise.all([
          w.handlers.git({ op: 'pipelines', repo, args: { all: true } }),
          w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
        ]),
        new Promise((_, rej) => setTimeout(() => rej(new Error('waited for held server')), 1000))
      ])
      assert(r1.cache?.fromCache === true && r2.cache?.fromCache === true, 'both surfaces should get cached answer')
      await reqP
      srv.releaseAll()
      await settlePipes(w)
      assert(srv.listRequests === 1, `expected 1 list request for two surfaces, got ${srv.listRequests}`)
    } finally {
      srv.releaseAll()
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (c) change is posted (gitlab, github)
for (const kind of ['gitlab', 'github']) {
  await check(`5.1c change is posted (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 10, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51c-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51C_${kind}` }])
    const cacheDir = newCacheDir(`51c-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0].state === 'running', `expected running initially, got ${r1.items[0].state}`)
      w.posts.length = 0

      // State changes on server
      srv.state.pipes[0].state = 'passed'
      srv.state.pipes[0].duration = 42
      t += 5000
      const postP = w.waitForPost((m) => m.name === 'pipelines.changed')
      postP.catch(() => {})
      const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r2.cache?.fromCache === true && r2.items[0].state === 'running', 'due read should return cached copy immediately')
      const msg = await postP
      await settlePipes(w)

      const pipePosts = w.posts.filter((m) => m.name === 'pipelines.changed')
      assert(pipePosts.length === 1, `expected pipelines.changed posted once, got ${pipePosts.length}`)
      assert(msg.data?.repo === repo, `expected locator ${repo}, got ${JSON.stringify(msg.data)}`)

      const r3 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r3.items[0].state === 'passed', `expected new state passed, got ${r3.items[0].state}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (d) no post when unchanged (gitlab, github)
for (const kind of ['gitlab', 'github']) {
  await check(`5.1d no post when unchanged (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 10, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51d-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51D_${kind}` }])
    const cacheDir = newCacheDir(`51d-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      const coldPosts = w.posts.filter((m) => m.name === 'pipelines.changed').length
      assert(coldPosts === 0, `expected 0 posts on cold load, got ${coldPosts}`)

      t += 5000
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      await settlePipes(w)
      const refreshPosts = w.posts.filter((m) => m.name === 'pipelines.changed').length
      assert(refreshPosts === 0, `expected 0 posts when unchanged, got ${refreshPosts}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (e) failed refresh (gitlab, github, bitbucket): 500, 200 {"message":"maintenance"}, and malformed [null]
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`5.1e failed refresh (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 10, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51e-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51E_${kind}` }])
    const cacheDir = newCacheDir(`51e-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items.length === 10 && r1.cache?.failed === false, 'initial load ok')

      // 1. Server answers 500
      srv.state.listStatus = 500
      t += 5000
      const r500 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r500.items.length === 10, `expected 10 cached items on 500, got ${r500.items.length}`)
      assert(r500.cache?.failed === true, `expected cache.failed === true on 500, got ${JSON.stringify(r500.cache)}`)
      assert(r500.cache?.fromCache === true, 'expected fromCache=true on failed refresh')

      // Recover
      srv.state.listStatus = 200
      const rOk = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(rOk.cache?.failed === false, 'expected recovery to clear cache.failed')

      // 2. 200 with {"message":"maintenance"}
      srv.state.listBodyOverride = { message: 'maintenance' }
      t += 5000
      const rMaint = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(rMaint.items.length === 10, `expected 10 cached items on maintenance JSON, got ${rMaint.items.length}`)
      assert(rMaint.cache?.failed === true, `expected cache.failed === true on maintenance JSON, got ${JSON.stringify(rMaint.cache)}`)

      // 3. Malformed array element ([null])
      srv.state.listBodyOverride =
        kind === 'github' ? { workflow_runs: [null] } : kind === 'bitbucket' ? { values: [null] } : [null]
      t += 5000
      const rBad = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(rBad.items.length === 10 && rBad.cache?.failed === true, 'malformed [null] must keep cached copy with failed=true')
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (f) same path, two machines (gitlab, github)
for (const kind of ['gitlab', 'github']) {
  await check(`5.1f same path, two machines (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 5, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    // One repo path on disk, accessed under two execution hosts with the same login and same remote project
    const appPath = makeRepo(`51f-app-${kind}`, remoteUrl, kind)
    const homeA = path.join(W, `home-51f-a-${kind}`)
    const homeB = path.join(W, `home-51f-b-${kind}`)
    fs.mkdirSync(homeA, { recursive: true })
    fs.mkdirSync(homeB, { recursive: true })
    const sharedTok = `SHARED_TOK_51F_${kind}`
    writeCreds([{ origin, token: sharedTok }], path.join(homeA, '.gitconfig'))
    writeCreds([{ origin, token: sharedTok }], path.join(homeB, '.gitconfig'))

    const cacheDir = newCacheDir(`51f-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: {
        GITX_API_KIND: kind,
        GITX_API_BASE: apiBase,
        FAKE_SSH_HOMES: JSON.stringify({ 'srv-a': homeA, 'srv-b': homeB }),
        FAKE_ORCA_ENVS: JSON.stringify([])
      }
    })
    try {
      const locA = `ssh://srv-a${appPath}`
      const locB = `ssh://srv-b${appPath}`
      const rA = await w.handlers.git({ op: 'pipelines', repo: locA, args: { all: true } })
      assert(rA.items.length === 5 && srv.listRequests === 1, `expected 1 list request for srv-a, got ${srv.listRequests}`)

      // Second machine with same path, same project, same login: must hit server (count === 2, not 1)
      const rB = await w.handlers.git({ op: 'pipelines', repo: locB, args: { all: true } })
      assert(rB.items.length === 5, `expected 5 items for srv-b`)
      assert(srv.listRequests === 2, `expected 2 list requests (distinct exec keys), got ${srv.listRequests}`)
      assert(rB.cache?.fromCache === false, 'second machine first call must not read first machine cache')

      // Trigger a change on srv-b and verify the post carries its ssh:// locator
      w.posts.length = 0
      srv.state.pipes[0].state = 'passed'
      t += 5000
      const postP = w.waitForPost((m) => m.name === 'pipelines.changed')
      postP.catch(() => {})
      await w.handlers.git({ op: 'pipelines', repo: locB, args: { all: true } })
      const msg = await postP
      await settlePipes(w)
      assert(msg.data?.repo === locB, `expected remote post locator ${locB}, got ${JSON.stringify(msg.data)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (g) one branch or commit is not cached, including { all: true, sha } (gitlab, github, bitbucket)
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`5.1g one branch is not cached (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 8, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51g-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51G_${kind}` }])
    const cacheDir = newCacheDir(`51g-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { branch: 'main' } })
      await w.handlers.git({ op: 'pipelines', repo, args: { branch: 'main' } })
      assert(srv.listRequests === 2, `expected 2 branch requests, got ${srv.listRequests}`)

      await w.handlers.git({ op: 'pipelines', repo, args: { sha: 'abc0000' } })
      await w.handlers.git({ op: 'pipelines', repo, args: { sha: 'abc0000' } })
      assert(srv.listRequests === 4, `expected 4 total requests including sha, got ${srv.listRequests}`)

      // A7: populate full-list cache, then call { all: true, sha } twice -> must keep commit filter & 50 limit and stay out of full-list cache
      const full1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(full1.items.length === 8, `expected 8 full rows, got ${full1.items.length}`)
      srv.resetCounts()

      const sha1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, sha: 'abc0000' } })
      const sha2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, sha: 'abc0000' } })
      assert(sha1.items.length === 1 && sha1.items[0].sha === 'abc0000', `expected 1 filtered row for all+sha, got ${sha1.items.length}`)
      assert(sha2.items.length === 1 && sha2.items[0].sha === 'abc0000', `expected 1 filtered row on second all+sha, got ${sha2.items.length}`)
      assert(srv.listRequests === 2, `expected 2 server requests for all+sha, got ${srv.listRequests}`)
      const shaReqs = srv.log.filter((e) => e.isList)
      const expectParam = kind === 'github' ? 'head_sha=abc0000' : kind === 'bitbucket' ? 'target.commit.hash=abc0000' : 'sha=abc0000'
      const expectLimit = kind === 'bitbucket' ? 'pagelen=50' : 'per_page=50'
      assert(
        shaReqs.every((e) => e.query.includes(expectParam) && e.query.includes(expectLimit)),
        `expected ${expectParam} and ${expectLimit} on all+sha requests, got ${JSON.stringify(shaReqs.map((e) => e.query))}`
      )

      // Full-list cache must remain intact with all 8 rows
      srv.resetCounts()
      const full2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(full2.items.length === 8 && full2.cache?.fromCache === true && srv.listRequests === 0, 'full-list cache must remain unfiltered')
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (h) access revoked (gitlab, github, bitbucket) + 403 deletes only that list
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`5.1h access revoked (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 50, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51h-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51H_${kind}` }])
    const cacheDir = newCacheDir(`51h-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items.length === 50, 'initial 50 items')
      w.posts.length = 0

      // 401 on list request
      srv.state.listStatus = 401
      srv.state.listBodyOverride = { message: '401 Unauthorized' }
      let err1 = null
      try {
        await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      } catch (e) {
        err1 = e
      }
      assert(err1 && /401|not allowed/i.test(err1.message), `expected 401 rejection on first call, got ${err1?.message}`)

      // Second call must reject too without returning the 50 cached rows
      let err2 = null
      try {
        await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      } catch (e) {
        err2 = e
      }
      assert(err2 && /401|not allowed/i.test(err2.message), `expected 401 rejection on second call, got ${err2?.message}`)

      const pipePosts = w.posts.filter((m) => m.name === 'pipelines.changed')
      assert(pipePosts.length === 1, `expected pipelines.changed posted once, got ${pipePosts.length}`)
      assert(pipePosts[0].data?.repo === repo, `expected repo ${repo} in post`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// 403 deletes only that list's copy, leaving another project on the same host cached
await check('5.1h-403 removes only that list copy (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 5, runningCount: 0 })
  await srv.listen()
  const { origin, apiBase } = providerEnv('gitlab', srv)
  const repoA = makeRepo('51h403-a', `${origin}/group/proj-a.git`, 'gitlab')
  const repoB = makeRepo('51h403-b', `${origin}/group/proj-b.git`, 'gitlab')
  writeCreds([{ origin, token: 'TOK_51H_403' }])
  const cacheDir = newCacheDir('51h-403')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo: repoA, args: { all: true } })
    await w.handlers.git({ op: 'pipelines', repo: repoB, args: { all: true } })

    // 403 for proj-a only
    srv.state.statusByPath = (p) => (p.includes('proj-a') ? { code: 403, body: { message: 'Forbidden' } } : null)
    let err403 = null
    try {
      await w.handlers.git({ op: 'pipelines', repo: repoA, args: { all: true, fresh: true } })
    } catch (e) {
      err403 = e
    }
    assert(err403 && /403|Forbidden/i.test(err403.message), `expected 403 error, got ${err403?.message}`)

    // proj-b is still cached and served without hitting the server
    srv.resetCounts()
    const rB = await w.handlers.git({ op: 'pipelines', repo: repoB, args: { all: true } })
    assert(rB.items.length === 5 && rB.cache?.fromCache === true && srv.listRequests === 0, 'proj-b must remain cached after 403 on proj-a')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (i) another login (gitlab, github)
for (const kind of ['gitlab', 'github']) {
  await check(`5.1i another login (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 10, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51i-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_A_${kind}` }])
    const cacheDir = newCacheDir(`51i-${kind}`)
    const storage = new Map()

    const w1 = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items.length === 10, 'initial load for login A')
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    // Change token to B and restart with answers held
    writeCreds([{ origin, token: `TOK_B_${kind}` }])
    srv.state.hold = true
    const reqP = srv.waitForRequest((e) => e.isList)
    reqP.catch(() => {})
    const w2 = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      let settled = false
      const callP = w2.handlers.git({ op: 'pipelines', repo, args: { all: true } }).then((res) => {
        settled = true
        return res
      })
      await reqP
      await new Promise((r) => setImmediate(r))
      assert(!settled, 'call for another login must wait for server instead of returning login A cache')
      srv.releaseAll()
      const r2 = await callP
      assert(r2.items.length === 10 && r2.cache?.fromCache === false, 'should resolve from server after release')
    } finally {
      srv.releaseAll()
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  })
}

// (j) during a hold (gitlab, github)
for (const kind of ['gitlab', 'github']) {
  await check(`5.1j during a hold (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 10, runningCount: 1 })
    await srv.listen()
    const { host, origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51j-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51J_${kind}` }])
    const cacheDir = newCacheDir(`51j-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      w.posts.length = 0

      // Trigger hold via 429 on forced refresh
      srv.state.listStatus = 429
      srv.state.listHeaders = { 'retry-after': '60' }
      const rLimit = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(rLimit.items.length === 10 && rLimit.holds?.length === 1 && rLimit.holds[0].host === host, `expected cached rows + holds on 429, got ${JSON.stringify({ n: rLimit.items?.length, holds: rLimit.holds })}`)
      const startPosts = w.posts.filter((m) => m.name === 'pipelines.changed' && m.data?.repo === repo)
      assert(startPosts.length === 1, `expected 1 pipelines.changed on hold start, got ${startPosts.length}`)

      // During hold: both normal and fresh: true return cached rows with holds filled and send 0 requests
      srv.resetCounts()
      t += 10_000
      const rHeld1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(rHeld1.items.length === 10 && rHeld1.cache?.fromCache === true && rHeld1.holds?.length === 1, 'cached list + holds during hold')
      const rHeld2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(rHeld2.items.length === 10 && rHeld2.cache?.fromCache === true && rHeld2.holds?.length === 1, 'cached list + holds on fresh: true during hold')
      assert(srv.totalRequests === 0, `expected 0 requests during hold, got ${srv.totalRequests}`)

      // Hold expires: pipelines.changed posted on hold end
      w.posts.length = 0
      t += 60_000
      w.mod._test.budget._tick()
      const endPosts = w.posts.filter((m) => m.name === 'pipelines.changed' && m.data?.repo === repo)
      assert(endPosts.length === 1, `expected 1 pipelines.changed on hold end, got ${endPosts.length}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (k) light, then full (gitlab, github)
for (const kind of ['gitlab', 'github']) {
  await check(`5.1k light, then full (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 10, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51k-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51K_${kind}` }])
    const cacheDir = newCacheDir(`51k-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      // 1. Cold light call: returns rows, stores nothing
      const rLight = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
      assert(rLight.items.length === 10 && rLight.cache?.fromCache === false, 'cold light call returns rows from service')
      if (kind === 'gitlab') {
        assert(!rLight.items[0].stages, 'light gitlab call should not include stages')
      }

      // 2. Full call at once: fetches details and stores full: true
      const rFull = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(rFull.items.length === 10 && rFull.cache?.fromCache === false, 'full call after light must fetch from service')
      if (kind === 'gitlab') {
        assert(Array.isArray(rFull.items[0].stages) && rFull.items[0].stages.length > 0 && rFull.items[0].commitTitle, 'full gitlab call must carry details')
      }

      // 3. Third call 1 second later: answered from cache WITH details
      srv.resetCounts()
      t += 1000
      const rCached = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(rCached.cache?.fromCache === true && srv.totalRequests === 0, `expected cached answer with 0 requests, got fromCache=${rCached.cache?.fromCache} reqs=${srv.totalRequests}`)
      if (kind === 'gitlab') {
        assert(Array.isArray(rCached.items[0].stages) && rCached.items[0].stages.length > 0 && rCached.items[0].commitTitle, 'cached gitlab call must keep details')
      }

      // 4. Subsequent light call with a cached copy returns cached rows without hitting server
      const rLightCached = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
      assert(rLightCached.cache?.fromCache === true && srv.totalRequests === 0 && rLightCached.items.length === 10, 'light call with cached copy should return cached rows')
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (l) finished and old (gitlab, github)
for (const kind of ['gitlab', 'github']) {
  await check(`5.1l finished and old (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 5, runningCount: 0 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51l-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51L_${kind}` }])
    const cacheDir = newCacheDir(`51l-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.cache?.interval === null, `expected interval === null when all finished, got ${r1.cache?.interval}`)

      // 1 minute later (server held so we inspect cached answer immediately)
      t += 60_000
      srv.state.hold = true
      const r2 = await Promise.race([
        w.handlers.git({ op: 'pipelines', repo, args: { all: true } }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('waited for held server')), 1000))
      ])
      assert(r2.cache?.fromCache === true && r2.cache?.interval === null, `expected interval === null after 1 min, got ${JSON.stringify(r2.cache)}`)
      srv.releaseAll()
      await settlePipes(w)

      // When a pipeline is running, interval is non-null (GITX_PIPE_WATCH = 200)
      srv.state.pipes[0].state = 'running'
      const r3 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r3.cache?.interval === 200, `expected interval === 200 when running, got ${r3.cache?.interval}`)
    } finally {
      srv.releaseAll()
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (m) pipelineAct forces a refresh using requests started after the action (gitlab, github, bitbucket)
for (const kind of ['gitlab', 'github', 'bitbucket']) {
  await check(`5.1m pipelineAct forces refresh (${kind})`, async () => {
    let t = T0
    const srv = createPipesServer(kind, { count: 5, runningCount: 0 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv(kind, srv)
    const repo = makeRepo(`51m-${kind}`, remoteUrl, kind)
    writeCreds([{ origin, token: `TOK_51M_${kind}` }])
    const cacheDir = newCacheDir(`51m-${kind}`)
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: kind, GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0].state === 'passed', 'initially passed')
      w.posts.length = 0

      // When action POST arrives, server transitions pipe 0 to running
      srv.state.onAction = () => {
        srv.state.pipes[0].state = 'running'
      }
      const postP = w.waitForPost((m) => m.name === 'pipelines.changed')
      postP.catch(() => {})
      await w.handlers.git({ op: 'pipelineAct', repo, args: { id: r1.items[0].id, action: 'retry' } })
      await postP
      await settlePipes(w)

      const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r2.items[0].state === 'running', `expected running after pipelineAct refresh, got ${r2.items[0].state}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  })
}

// (n) CLI sign-in with token env var (unknown identity: nothing cached) & account switch mid-refresh
await check('5.1n CLI unknown identity and account switch (github)', async () => {
  let t = T0
  const srv = createPipesServer('github', { count: 5, runningCount: 0 })
  await srv.listen()
  const { apiBase } = providerEnv('github', srv)
  const repo = makeRepo('51n-gh', 'https://github.com/o/r.git', 'github')
  writeCreds()
  const cacheDir1 = newCacheDir('51n-envtok')
  const w1 = await startWorker({
    cacheDir: cacheDir1,
    clock: () => t,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: apiBase,
      FAKE_FORGE_CLI_USER: 'ana',
      GH_TOKEN: 'secret-env-tok'
    }
  })
  try {
    const r1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    const r2 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items.length === 5 && r2.items.length === 5, 'CLI with GH_TOKEN returns items')
    assert(r2.cache?.fromCache === false && srv.listRequests === 2, `expected nothing cached when GH_TOKEN set, got listReqs=${srv.listRequests} fromCache=${r2.cache?.fromCache}`)
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Account switch while refresh runs: stores nothing under old account
  srv.resetCounts()
  const userFile = path.join(W, 'cli-user-51n.txt')
  fs.writeFileSync(userFile, 'ana')
  const cacheDir2 = newCacheDir('51n-switch')
  const storage2 = new Map()
  const w2 = await startWorker({
    storage: storage2,
    cacheDir: cacheDir2,
    clock: () => t,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: apiBase,
      FAKE_FORGE_CLI_USER_FILE: userFile
    }
  })
  try {
    srv.state.hold = true
    const reqP = srv.waitForRequest((e) => e.isList)
    reqP.catch(() => {})
    const p = w2.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await reqP
    // Switch configured account while request is in flight
    fs.writeFileSync(userFile, 'bob')
    srv.releaseAll()
    let threw = false
    try {
      await p
    } catch {
      threw = true
    }
    assert(threw, 'refresh during CLI account switch should reject instead of caching under old account')
    // Switch back to ana and verify nothing was stored under ana
    fs.writeFileSync(userFile, 'ana')
    srv.resetCounts()
    const rAna = await w2.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(rAna.cache?.fromCache === false && srv.listRequests === 1, 'nothing must have been cached for ana during account switch')
  } finally {
    srv.releaseAll()
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// ==================== Task 5.2: Finished pipelines keep their details ====================

// (a) GitLab, mostly finished: 25 newest loaded, 23 passed/failed, 2 running; restart; forced refresh asks only the 2 running
await check('5.2a GitLab, mostly finished', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 30, runningCount: 2 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('52a-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_52A_GL' }])
  const cacheDir = newCacheDir('52a-gl')
  const storage = new Map()

  const runningIds = new Set(srv.state.pipes.slice(0, 2).map((p) => p.id))
  const w1 = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items.length === 30, `expected 30 items, got ${r1.items.length}`)
    assert(r1.items.slice(0, 25).every((x) => Array.isArray(x.stages) && x.commitTitle && x.by), 'all 25 newest must have details on cold load')
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Restart worker and force a refresh
  srv.resetCounts()
  const w2 = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r2 = await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    assert(r2.items.length === 30, `expected 30 items after refresh, got ${r2.items.length}`)
    assert(r2.items.slice(0, 25).every((x) => Array.isArray(x.stages) && x.commitTitle && x.by), 'all 25 newest must still have details after restart refresh')
    assert(srv.listRequests === 1, `expected 1 list request, got ${srv.listRequests}`)

    const detailIds = new Set()
    for (const e of srv.log) {
      const m = e.path.match(/\/pipelines\/(\d+)(?:\/jobs)?$/)
      if (m) detailIds.add(+m[1])
    }
    assert(
      detailIds.size === 2 && [...detailIds].every((id) => runningIds.has(id)),
      `expected detail requests only for running ids ${[...runningIds]}, got ${[...detailIds]}`
    )
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// (b) run again (GitLab): cached failed pipeline reported as running -> details requested again, new details shown
await check('5.2b run again (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 5, runningCount: 0 })
  srv.state.pipes[0].state = 'failed'
  srv.state.pipes[0].user = 'olduser'
  srv.state.pipes[0].stages = ['build', 'old-stage']
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('52b-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_52B_GL' }])
  const cacheDir = newCacheDir('52b-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items[0].state === 'failed' && r1.items[0].by === 'olduser' && r1.items[0].stages.some((s) => s.name === 'old-stage'), 'initial failed details cached')

    // Pipeline is run again -> now reported as running with new details
    srv.state.pipes[0].state = 'running'
    srv.state.pipes[0].user = 'newuser'
    srv.state.pipes[0].stages = ['build', 'rerun-stage']
    srv.resetCounts()

    const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    const p0 = r2.items[0]
    assert(p0.state === 'running', `expected running, got ${p0.state}`)
    assert(p0.by === 'newuser', `expected new author newuser, got ${p0.by}`)
    assert(p0.stages.some((s) => s.name === 'rerun-stage' && s.state === 'running'), `expected new stages, got ${JSON.stringify(p0.stages)}`)
    const reqFor0 = srv.log.filter((e) => e.path.includes(`/pipelines/${p0.id}`))
    assert(reqFor0.length >= 2, `expected detail + jobs requested again for pipeline ${p0.id}, got ${reqFor0.length}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (c) finished after running (GitLab): running -> passes -> requested once more and then no more
await check('5.2c finished after running (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 5, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('52c-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_52C_GL' }])
  const cacheDir = newCacheDir('52c-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    const pid = r1.items[0].id
    assert(r1.items[0].state === 'running', 'starts running')

    // Pipeline passes -> details requested once more
    srv.state.pipes[0].state = 'passed'
    srv.state.pipes[0].duration = 99
    srv.resetCounts()
    const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    assert(r2.items[0].state === 'passed' && r2.items[0].duration === 99, 'shows finished details')
    const reqs2 = srv.log.filter((e) => e.path.includes(`/pipelines/${pid}`))
    assert(reqs2.length >= 2, `expected detail requests when finishing, got ${reqs2.length}`)

    // Subsequent refresh -> NO more detail requests for that finished pipeline
    srv.resetCounts()
    const r3 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    assert(r3.items[0].state === 'passed' && r3.items[0].duration === 99, 'keeps finished details')
    const reqs3 = srv.log.filter((e) => e.path.includes(`/pipelines/${pid}`))
    assert(reqs3.length === 0, `expected 0 detail requests once finished, got ${reqs3.length}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (d) Bitbucket: (a) mostly finished after restart + (b) run again
await check('5.2d Bitbucket mostly finished and run again', async () => {
  let t = T0
  const srv = createPipesServer('bitbucket', { count: 30, runningCount: 2 })
  srv.state.pipes[2].state = 'failed'
  srv.state.pipes[2].stages = ['Build', 'OldStep']
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
  const repo = makeRepo('52d-bb', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_52D_BB' }])
  const cacheDir = newCacheDir('52d-bb')
  const storage = new Map()
  const runningUuids = new Set(srv.state.pipes.slice(0, 2).map((p) => p.uuid))

  const w1 = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items.length === 30 && r1.items.slice(0, 25).every((x) => Array.isArray(x.stages) && x.commitTitle), 'cold bitbucket load has steps + commit titles')
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Restart: forced refresh sends 1 list request + steps requests only for the 2 running pipelines
  srv.resetCounts()
  const w2 = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
  })
  try {
    const r2 = await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    assert(r2.items.slice(0, 25).every((x) => Array.isArray(x.stages) && x.commitTitle), 'bitbucket details preserved after restart')
    assert(srv.listRequests === 1, `expected 1 bitbucket list request, got ${srv.listRequests}`)
    const stepUuids = new Set()
    for (const e of srv.log) {
      const m = e.path.match(/\/pipelines\/([^/]+)\/steps\/$/)
      if (m) stepUuids.add(decodeURIComponent(m[1]))
    }
    assert(
      stepUuids.size === 2 && [...stepUuids].every((u) => runningUuids.has(u)),
      `expected steps only for running uuids ${[...runningUuids]}, got ${[...stepUuids]}`
    )

    // Run again: cached failed pipeline (index 2) is reported as running -> steps requested again, new steps shown
    const rerunUuid = srv.state.pipes[2].uuid
    srv.state.pipes[2].state = 'running'
    srv.state.pipes[2].stages = ['Build', 'NewRerunStep']
    srv.resetCounts()
    const r3 = await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    const item2 = r3.items.find((x) => x.id === rerunUuid)
    assert(item2 && item2.state === 'running', `expected running for ${rerunUuid}, got ${item2?.state}`)
    assert(item2.stages?.[1]?.name === 'NewRerunStep' && item2.stages[1].state === 'running', `expected new steps, got ${JSON.stringify(item2.stages)}`)
    const requestedRerun = srv.log.some((e) => decodeURIComponent(e.path).includes(rerunUuid) && e.path.endsWith('/steps/'))
    assert(requestedRerun, `expected steps requested again for ${rerunUuid}`)
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
    await srv.close()
  }
})

// (e) no log on disk: jobLog marker never appears in any file in cacheDir
await check('5.2e no log on disk (gitlab)', async () => {
  let t = T0
  const marker = 'UNIQUE_JOB_LOG_MARKER_NEVER_CACHE_424242'
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 0 })
  srv.state.jobLogText = `step 1\n${marker}\nstep 2\n`
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('52e-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_52E_GL' }])
  const cacheDir = newCacheDir('52e-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    const logRes = await w.handlers.git({ op: 'jobLog', repo, args: { id: 10001 } })
    assert(logRes.log.includes(marker), 'jobLog should return the log text')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
  for (const name of fs.readdirSync(cacheDir)) {
    const content = fs.readFileSync(path.join(cacheDir, name))
    assert(!content.includes(marker), `cache file ${name} leaked job log marker`)
  }
})

// (f) two projects, same pipeline id: details of pipeline 7 of project A are not shown for pipeline 7 of project B
await check('5.2f two projects, same pipeline id (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 1, runningCount: 0 })
  srv.state.pipes[0].id = 7
  srv.state.pipes[0].state = 'passed'
  srv.state.statusByPath = (p) => {
    if (p.includes('proj-a/pipelines/7') || p.includes('proj-a%2F')) return null
    const isB = p.includes('proj-b')
    if (isB && /\/pipelines\/7$/.test(p)) {
      return { code: 200, body: { id: 7, status: 'success', user: { username: 'bob-b', name: 'Bob B' }, duration: 222, finished_at: srv.state.pipes[0].updated, name: null, tag: false } }
    }
    if (isB && /\/pipelines\/7\/jobs$/.test(p)) {
      return { code: 200, body: [{ id: 71, stage: 'stage-B', name: 'stage-B', status: 'success' }] }
    }
    if (isB && /\/repository\/commits\//.test(p)) {
      return { code: 200, body: { title: 'Commit of Project B' } }
    }
    return null
  }
  srv.state.pipes[0].user = 'alice-a'
  srv.state.pipes[0].userName = 'Alice A'
  srv.state.pipes[0].stages = ['stage-A']
  srv.state.pipes[0].commitTitle = 'Commit of Project A'
  await srv.listen()
  const { origin, apiBase } = providerEnv('gitlab', srv)
  const repoA = makeRepo('52f-a', `${origin}/group/proj-a.git`, 'gitlab')
  const repoB = makeRepo('52f-b', `${origin}/group/proj-b.git`, 'gitlab')
  writeCreds([{ origin, token: 'TOK_52F_GL' }])
  const cacheDir = newCacheDir('52f-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const rA = await w.handlers.git({ op: 'pipelines', repo: repoA, args: { all: true } })
    assert(rA.items[0].id === 7 && rA.items[0].by === 'alice-a' && rA.items[0].stages[0].name === 'stage-A' && rA.items[0].commitTitle === 'Commit of Project A', `project A details wrong: ${JSON.stringify(rA.items[0])}`)

    const rB = await w.handlers.git({ op: 'pipelines', repo: repoB, args: { all: true } })
    assert(rB.items[0].id === 7 && rB.items[0].by === 'bob-b' && rB.items[0].stages[0].name === 'stage-B' && rB.items[0].commitTitle === 'Commit of Project B', `project B must not show project A details: ${JSON.stringify(rB.items[0])}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// ==================== Task 5.3: Running pipelines in view refresh by themselves ====================

// (a) watching a run (gitlab, GITX_PIPE_WATCH=200)
await check('5.3a watching a run (gitlab)', async () => {
  const srv = createPipesServer('gitlab', { count: 5, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('53a-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_53A_GL' }])
  const cacheDir = newCacheDir('53a-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    pipeWatch: 200,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items[0].state === 'running', 'starts running')
    w.posts.length = 0

    const watchRes = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
    assert(watchRes?.ok === true && typeof watchRes.at === 'number' && watchRes.at > 0, `expected { ok: true, at }, got ${JSON.stringify(watchRes)}`)

    // Server turns pipeline to success; watch refreshes by itself within ~200ms + request time
    const tStart = Date.now()
    srv.state.pipes[0].state = 'passed'
    const postP = w.waitForPost((m) => m.name === 'pipelines.changed' && m.data?.repo === repo, 2000)
    postP.catch(() => {})
    const msg = await postP
    const elapsed = Date.now() - tStart
    assert(msg.data?.repo === repo, `expected repo ${repo}, got ${JSON.stringify(msg.data)}`)
    assert(elapsed < 1500, `expected watch update quickly (~200ms + req), took ${elapsed}ms`)

    const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r2.items[0].state === 'passed', `expected passed after watch tick, got ${r2.items[0].state}`)
    const watchRes2 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
    assert(watchRes2.at >= watchRes.at, 'watch answer should carry updated cache time')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (b) hidden: visible: false -> no pipelines request on subsequent watch ticks
await check('5.3b hidden (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('53b-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_53B_GL' }])
  const cacheDir = newCacheDir('53b-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
    await w.handlers['pipelines.watch']({ repo, visible: false, id: 'tab-1' })
    srv.resetCounts()
    for (let i = 0; i < 3; i++) {
      t += 15_000
      await w.mod._test.tickWatch()
    }
    assert(srv.listRequests === 0, `expected 0 pipelines requests while hidden, got ${srv.listRequests}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (c) all finished: passed, failed, canceled, skipped, manual -> no request across watch ticks
await check('5.3c all finished (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 5, runningCount: 0 })
  srv.state.pipes[0].state = 'passed'
  srv.state.pipes[1].state = 'failed'
  srv.state.pipes[2].state = 'canceled'
  srv.state.pipes[3].state = 'skipped'
  srv.state.pipes[4].state = 'manual'
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('53c-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_53C_GL' }])
  const cacheDir = newCacheDir('53c-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
    srv.resetCounts()
    for (let i = 0; i < 4; i++) {
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
      await w.mod._test.tickWatch()
    }
    assert(srv.listRequests === 0, `expected 0 requests when all pipelines finished, got ${srv.listRequests}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (d) the watch stops by itself: after running pipeline finishes, no further refreshes on later ticks
await check('5.3d the watch stops by itself (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('53d-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_53D_GL' }])
  const cacheDir = newCacheDir('53d-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    w.posts.length = 0
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
    srv.state.pipes[0].state = 'passed'
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
    await w.mod._test.tickWatch()
    assert(w.posts.some((m) => m.name === 'pipelines.changed' && m.data?.repo === repo), 'watch should post change when pipeline finishes')

    srv.resetCounts()
    for (let i = 0; i < 3; i++) {
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
      await w.mod._test.tickWatch()
    }
    assert(srv.listRequests === 0, `expected watch to stop after pipeline finished, got ${srv.listRequests} further refreshes`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (e) two surfaces: one refresh per interval; closing one keeps watch; closing both stops it
await check('5.3e two surfaces (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('53e-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_53E_GL' }])
  const cacheDir = newCacheDir('53e-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-2' })

    // Advance one 15s interval: two visible surfaces cause exactly 1 refresh
    srv.resetCounts()
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-2' })
    await w.mod._test.tickWatch()
    assert(srv.listRequests === 1, `expected 1 refresh for two surfaces, got ${srv.listRequests}`)

    // Close surf-1 -> surf-2 keeps the watch alive
    await w.handlers['pipelines.watch']({ repo, visible: false, id: 'surf-1' })
    srv.resetCounts()
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-2' })
    await w.mod._test.tickWatch()
    assert(srv.listRequests === 1, `expected watch to keep running with 1 surface left, got ${srv.listRequests}`)

    // Close surf-2 -> watch stops
    await w.handlers['pipelines.watch']({ repo, visible: false, id: 'surf-2' })
    srv.resetCounts()
    t += 15_000
    await w.mod._test.tickWatch()
    assert(srv.listRequests === 0, `expected 0 refreshes after both surfaces closed, got ${srv.listRequests}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (f) silent surface: dropped after 25 simulated seconds without a keepalive
await check('5.3f silent surface (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('53f-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_53F_GL' }])
  const cacheDir = newCacheDir('53f-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-silent' })

    // At +15s (< 25s): still alive, ticks once
    srv.resetCounts()
    t += 15_000
    await w.mod._test.tickWatch()
    assert(srv.listRequests === 1, `expected 1 tick at +15s before 25s timeout, got ${srv.listRequests}`)

    // At +30s (>= 25s since T0 without heartbeat): dropped, 0 ticks
    srv.resetCounts()
    t += 15_000
    await w.mod._test.tickWatch()
    assert(srv.listRequests === 0, `expected silent surface dropped after 25s, got ${srv.listRequests}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (g) bitbucket, one hour: 30 repos registered, 1 visible running pipeline, GitLab login beside it
await check('5.3g bitbucket, one hour', async () => {
  let t = T0
  let bbBgRequests = 0
  let bbWatchRefreshes = 0
  let glInboxRefreshes = 0
  const bbInboxSeen = new Set()

  const bbPipes = makePipes(5, { runningCount: 1 })
  const server = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://127.0.0.1')
    const p = u.pathname
    const send = (code, body, headers = {}) => {
      rs.writeHead(code, { 'Content-Type': 'application/json', ...headers })
      rs.end(JSON.stringify(body))
    }
    const isBb = p.startsWith('/repositories/') || p.startsWith('/pullrequests/') || p.startsWith('/user/permissions/') || rq.headers.authorization?.startsWith('Basic ')
    if (p === '/user') {
      if (isBb) {
        bbBgRequests++
        return send(200, { uuid: '{me-bb}', nickname: 'me', display_name: 'Me' })
      }
      return send(200, { username: 'me' })
    }
    if (isBb) {
      bbBgRequests++
      let m = p.match(/^\/repositories\/(ws\/r\d+)\/pullrequests$/)
      if (m) {
        bbInboxSeen.add(m[1])
        return send(200, {
          values: [
            {
              id: 1,
              title: `PR ${m[1]}`,
              state: 'OPEN',
              author: { uuid: '{ann}', nickname: 'ann', display_name: 'Ann' },
              reviewers: [{ uuid: '{me-bb}', nickname: 'me', display_name: 'Me' }],
              participants: [],
              source: { branch: { name: 'f1' }, commit: { hash: 'a1' } },
              destination: { branch: { name: 'main' }, repository: { full_name: m[1] } },
              links: { html: { href: `https://bitbucket.org/${m[1]}/pull-requests/1` } },
              created_on: '2026-12-01T10:00:00Z',
              updated_on: '2026-12-01T10:00:00Z',
              comment_count: 0,
              draft: false
            }
          ]
        })
      }
      if (/\/statuses$/.test(p)) return send(200, { values: [{ state: 'SUCCESSFUL' }] })
      if (p === '/repositories/ws/r0/pipelines/') {
        bbWatchRefreshes++
        return send(200, {
          values: bbPipes.map((x) => ({
            uuid: x.uuid,
            build_number: x.id,
            state: x.state === 'running' ? { name: 'IN_PROGRESS' } : { name: 'COMPLETED', result: { name: 'SUCCESSFUL' } },
            target: { type: 'pipeline_ref_target', ref_type: 'branch', ref_name: x.ref, commit: { hash: x.sha } },
            creator: { uuid: '{ann}', nickname: 'ann', display_name: 'Ann' },
            trigger: { name: 'PUSH' },
            created_on: x.created,
            completed_on: x.state === 'running' ? null : x.updated,
            duration_in_seconds: x.duration
          }))
        })
      }
      if (/^\/repositories\/ws\/r0\/pipelines\/[^/]+\/steps\/$/.test(p)) {
        return send(200, {
          values: [{ uuid: '{s1}', name: 'Build', state: { name: 'IN_PROGRESS' } }]
        })
      }
      if (/^\/repositories\/ws\/r0\/commit\//.test(p)) {
        return send(200, { message: 'Commit msg' })
      }
      return send(200, { values: [] })
    }
    if (p === '/merge_requests' && u.searchParams.get('reviewer_username') && u.searchParams.get('state') === 'opened') {
      glInboxRefreshes++
    }
    if (/\/merge_requests$/.test(p)) return send(200, [], { 'x-total': '0' })
    send(200, [])
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  const glHost = 'gitlab.example.test'
  const glRepo = makeRepo('53g-gl', `https://${glHost}/group/proj.git`, 'gitlab')
  const bbRepos = Array.from({ length: 30 }, (_, i) => makeRepo(`53g-bb-${i}`, `https://bitbucket.org/ws/r${i}.git`, 'bitbucket'))
  const workspaces = [
    { id: 'w-gl', kind: 'folder', name: 'gl', path: glRepo, hostId: 'local' },
    ...bbRepos.map((p, i) => ({ id: `w-bb-${i}`, kind: 'folder', name: `r${i}`, path: p, hostId: 'local' }))
  ]
  writeCreds([
    { origin: `https://${glHost}`, token: 'TOK_53G_GL' },
    { origin: 'https://bitbucket.org', token: 'TOK_53G_BB' }
  ])
  const cacheDir = newCacheDir('53g')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    workspaces,
    withStatusBar: true,
    pipeWatch: null,
    inboxInterval: null,
    env: { GITX_API_KIND: undefined, GITX_API_BASE: `http://127.0.0.1:${port}` }
  })
  try {
    // Load watched pipelines list on bbRepos[0] (user request before the simulated background hour)
    await w.handlers.git({ op: 'pipelines', repo: bbRepos[0], args: { all: true } })
    await w.handlers['pipelines.watch']({ repo: bbRepos[0], visible: true, id: 'tab-bb' })

    // Reset counters for the simulated 1-hour background run
    bbBgRequests = 0
    bbWatchRefreshes = 0
    glInboxRefreshes = 0
    bbInboxSeen.clear()

    for (let m = 0; m < 60; m++) {
      await w.handlers['pipelines.watch']({ repo: bbRepos[0], visible: true, id: 'tab-bb' })
      await w.mod._test.tickWatch()
      await w.mod._test.tick()
      t += 60_000
    }
    assert(bbBgRequests <= 700, `expected <= 700 Bitbucket background requests in 1h, got ${bbBgRequests}`)
    assert(bbWatchRefreshes >= 55, `expected watched list refreshed >= 55 times in 1h, got ${bbWatchRefreshes}`)
    assert(bbInboxSeen.size === 30, `expected all 30 Bitbucket repos inbox refreshed at least once, got ${bbInboxSeen.size}`)
    assert(glInboxRefreshes >= 19, `expected GitLab lists refreshed >= 19 times in 1h, got ${glInboxRefreshes}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await new Promise((r) => {
      server.closeAllConnections?.()
      server.close(r)
    })
  }
})

// (h) allowance used up: BudgetError causes watch to wait until retryAt and nothing throws
await check('5.3h allowance used up (bitbucket)', async () => {
  let t = T0
  const srv = createPipesServer('bitbucket', { count: 3, runningCount: 1 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
  const repo = makeRepo('53h-bb', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_53H_BB' }])
  const cacheDir = newCacheDir('53h-bb')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-bb' })

    // Exhaust the 700 hourly background budget at T0
    const who = `local|${host}`
    for (let i = 0; i < 700; i++) {
      await w.mod._test.budget.background(() => w.mod._test.budget.run(host, async () => {}, { who, hourly: 700 }))
    }

    // At +1 min: watch is due -> BudgetError caught internally, nothing throws, 0 requests hit server, nextAt set to retryAt
    srv.resetCounts()
    const attemptsBefore = w.mod._test.pipeWatchAttempts
    t += 60_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-bb' })
    await w.mod._test.tickWatch()
    assert(srv.totalRequests === 0, `expected 0 requests when budget exhausted, got ${srv.totalRequests}`)
    assert(w.mod._test.pipeWatchAttempts === attemptsBefore + 1, `expected 1 watch attempt at +1 min, got ${w.mod._test.pipeWatchAttempts - attemptsBefore}`)
    const ws1 = w.mod._test.pipeWatchState(repo)
    assert(ws1 && ws1.nextAt >= T0 + 3_600_000, `expected watch nextAt >= retryAt (${T0 + 3_600_000}), got ${ws1?.nextAt}`)

    // At +30 min (still before retryAt): watch is still waiting until retryAt -> neither budget.run nor server called
    t += 30 * 60_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-bb' })
    await w.mod._test.tickWatch()
    assert(srv.totalRequests === 0, `expected 0 requests before retryAt, got ${srv.totalRequests}`)
    assert(w.mod._test.pipeWatchAttempts === attemptsBefore + 1, `expected no watch attempt before retryAt, got ${w.mod._test.pipeWatchAttempts - attemptsBefore}`)
    const ws30 = w.mod._test.pipeWatchState(repo)
    assert(ws30 && ws30.nextAt >= T0 + 3_600_000, `expected watch nextAt still >= retryAt at +30m, got ${ws30?.nextAt}`)

    // At +61 min (past retryAt): budget window cleared, watch resumes and sends request
    t = T0 + 61 * 60_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-bb' })
    await w.mod._test.tickWatch()
    assert(srv.listRequests === 1, `expected 1 list request after retryAt, got ${srv.listRequests}`)
    assert(w.mod._test.pipeWatchAttempts === attemptsBefore + 2, `expected watch attempt after retryAt, got ${w.mod._test.pipeWatchAttempts - attemptsBefore}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (i) remote repository: watch refreshes through the remote machine and posts its ssh:// locator
await check('5.3i remote repository (gitlab)', async () => {
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const appPath = makeRepo('53i-app', remoteUrl, 'gitlab')
  const homeA = path.join(W, 'home-53i-a')
  fs.mkdirSync(homeA, { recursive: true })
  writeCreds([{ origin, token: 'TOK_53I_REMOTE' }], path.join(homeA, '.gitconfig'))
  const cacheDir = newCacheDir('53i-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    pipeWatch: 200,
    env: {
      GITX_API_KIND: 'gitlab',
      GITX_API_BASE: apiBase,
      FAKE_SSH_HOMES: JSON.stringify({ 'srv-a': homeA }),
      FAKE_ORCA_ENVS: JSON.stringify([])
    }
  })
  try {
    const locA = `ssh://srv-a${appPath}`
    await w.handlers.git({ op: 'pipelines', repo: locA, args: { all: true } })
    w.posts.length = 0
    const wr = await w.handlers['pipelines.watch']({ repo: locA, visible: true, id: 'remote-tab' })
    assert(wr?.ok === true && typeof wr.at === 'number', `expected ok+at for remote watch, got ${JSON.stringify(wr)}`)

    srv.state.pipes[0].state = 'passed'
    const postP = w.waitForPost((m) => m.name === 'pipelines.changed', 2000)
    postP.catch(() => {})
    const msg = await postP
    await settlePipes(w)
    assert(msg.data?.repo === locA, `expected remote locator ${locA}, got ${JSON.stringify(msg.data)}`)

    const r2 = await w.handlers.git({ op: 'pipelines', repo: locA, args: { all: true } })
    assert(r2.items[0].state === 'passed', `expected remote pipelines updated to passed, got ${r2.items[0].state}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (j) stop: after _test.stop() the armed watch timer is cleared and removed from tracked timers
await check('5.3j stop (gitlab)', async () => {
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('53j-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_53J_GL' }])
  const cacheDir = newCacheDir('53j-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    pipeWatch: 50,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    const beforeWatch = w.mod._test.activeTimerCount
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
    assert(w.mod._test.activeTimerCount === beforeWatch + 1, `expected armed watch timer before stop(), got ${w.mod._test.activeTimerCount - beforeWatch}`)
    await w.mod._test.stop()
    assert(w.mod._test.activeTimerCount === 0, `expected 0 active timers after stop(), got ${w.mod._test.activeTimerCount}`)
    srv.resetCounts()
    await w.mod._test.tickWatch?.()
    assert(srv.listRequests === 0, `expected 0 watch requests after stop(), got ${srv.listRequests}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// (k) real timer re-arms after a tick: two consecutive changes are posted by the real watch timer without tickWatch()
await check('5.3k real timer re-arms after a tick (gitlab)', async () => {
  const srv = createPipesServer('gitlab', { count: 2, runningCount: 1 })
  srv.state.pipes[0].duration = 10
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('53k-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_53K_GL' }])
  const cacheDir = newCacheDir('53k-gl')
  const w = await startWorker({
    cacheDir,
    pipeWatch: 120,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    w.posts.length = 0
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-rearm' })

    // First tick: still running with updated duration -> first pipelines.changed post
    srv.state.pipes[0].duration = 25
    const post1P = w.waitForPost((m) => m.name === 'pipelines.changed' && m.data?.repo === repo, 2000)
    post1P.catch(() => {})
    await post1P
    await settlePipes(w)

    // Second tick (real timer re-armed automatically): pipeline finishes -> second pipelines.changed post
    w.posts.length = 0
    srv.state.pipes[0].state = 'passed'
    srv.state.pipes[0].duration = 40
    const post2P = w.waitForPost((m) => m.name === 'pipelines.changed' && m.data?.repo === repo, 2000)
    post2P.catch(() => {})
    await post2P
    await settlePipes(w)

    const r = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r.items[0].state === 'passed' && r.items[0].duration === 40, `expected second real timer tick to update to passed/40, got ${r.items[0].state}/${r.items[0].duration}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// ==================== Task 5.4: "Not modified" for the GitHub pipelines list ====================

// (a) github, nothing changed (ETag + 304, cache.at moves, no post; changed list 200 shown; CLI sends no header)
await check('5.4a github, nothing changed', async () => {
  let t = T0
  let etag = 'W/"runs-v1"'
  let got304 = 0
  const srv = createPipesServer('github', { count: 5, runningCount: 1 })
  srv.state.listHeaders = { ETag: etag }
  srv.state.statusByPath = (p, rq) => {
    if (rq.method === 'GET' && /^\/repos\/[^/]+\/[^/]+\/actions\/runs$/.test(p)) {
      if (rq.headers['if-none-match'] === etag) {
        got304++
        return { code: 304, body: '', headers: { ETag: etag } }
      }
    }
    return null
  }
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('github', srv)
  const repo = makeRepo('54a-gh', remoteUrl, 'github')
  writeCreds([{ origin, token: 'TOK_54A_GH' }])
  const cacheDir = newCacheDir('54a-gh')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items.length === 5 && r1.items[0].state === 'running', 'initial GitHub runs loaded')
    const at1 = r1.cache.at
    assert(at1 === T0, `expected initial cache.at ${T0}, got ${at1}`)
    w.posts.length = 0

    // Next refresh past maxAge sends If-None-Match, gets 304, rows unchanged, cache.at moved, nothing posted
    srv.resetCounts()
    t += 10_000
    const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r2.cache?.fromCache === true, 'due read answers from cache immediately')
    await settlePipes(w)

    const listReq = srv.log.find((e) => e.isList)
    assert(listReq && listReq.headers['if-none-match'] === etag, `expected If-None-Match ${etag}, got ${JSON.stringify(listReq?.headers)}`)
    assert(got304 === 1, `expected 1 304 response, got ${got304}`)
    assert(w.posts.filter((m) => m.name === 'pipelines.changed').length === 0, 'nothing should be posted on 304')

    const r3 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r3.cache.at > at1, `expected cache.at to move on 304 (${at1} -> ${r3.cache.at})`)
    assert(r3.items.length === 5 && r3.items[0].state === 'running', 'rows unchanged after 304')

    // Changed list with new ETag answers 200 and is shown
    etag = 'W/"runs-v2"'
    srv.state.listHeaders = { ETag: etag }
    srv.state.pipes[0].state = 'passed'
    srv.resetCounts()
    t += 10_000
    const postP = w.waitForPost((m) => m.name === 'pipelines.changed' && m.data?.repo === repo)
    postP.catch(() => {})
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await postP
    await settlePipes(w)
    const r4 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r4.items[0].state === 'passed', `expected changed state passed after 200, got ${r4.items[0].state}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
  }

  // Command-line sign-in: no If-None-Match header is sent and caching still works
  srv.resetCounts()
  got304 = 0
  const cliRepo = makeRepo('54a-gh-cli', 'https://github.com/o/r.git', 'github')
  writeCreds()
  const cliCacheDir = newCacheDir('54a-gh-cli')
  const wCli = await startWorker({
    cacheDir: cliCacheDir,
    clock: () => t,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: apiBase,
      FAKE_FORGE_CLI_USER: 'ana'
    }
  })
  try {
    const c1 = await wCli.handlers.git({ op: 'pipelines', repo: cliRepo, args: { all: true } })
    assert(c1.items.length === 5 && c1.items[0].state === 'passed', 'CLI initial load ok')
    srv.resetCounts()
    t += 10_000
    await wCli.handlers.git({ op: 'pipelines', repo: cliRepo, args: { all: true } })
    await settlePipes(wCli)
    const cliListReq = srv.log.find((e) => e.isList)
    assert(cliListReq && !cliListReq.headers['if-none-match'], `CLI must not send If-None-Match, got ${JSON.stringify(cliListReq?.headers)}`)
    assert(got304 === 0, 'CLI must not receive 304')
  } finally {
    await wCli.mod._test.stop()
    wCli.restoreEnv()
    await srv.close()
  }
})

// ==================== Fix round 1 (Part A): A1 to A8 ====================

// A1: pipeline retried under same id (failed -> running -> failed, direct updated_at/completed_on change, and in-flight fetch racing pipelineAct)
await check('A1 rerun same id refreshes finished details (gitlab & bitbucket)', async () => {
  // Part 1: GitLab failed -> running -> failed outside plugin, plus restart
  {
    let t = T0
    const srv = createPipesServer('gitlab', { count: 2, runningCount: 0 })
    srv.state.pipes[0].state = 'failed'
    srv.state.pipes[0].user = 'olduser'
    srv.state.pipes[0].duration = 11
    srv.state.pipes[0].stages = ['build', 'old-stage']
    srv.state.pipes[0].updated = '2026-12-01T10:00:00Z'
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo('a1-gl', remoteUrl, 'gitlab')
    writeCreds([{ origin, token: 'TOK_A1_GL' }])
    const cacheDir = newCacheDir('a1-gl')
    const storage = new Map()

    const w1 = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0].state === 'failed' && r1.items[0].by === 'olduser' && r1.items[0].duration === 11, 'r1 failed olduser 11')

      // Retried externally -> seen running
      srv.state.pipes[0].state = 'running'
      srv.state.pipes[0].user = 'newuser'
      srv.state.pipes[0].duration = null
      srv.state.pipes[0].stages = ['build', 'new-stage']
      srv.state.pipes[0].updated = '2026-12-01T10:05:00Z'
      const r2 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r2.items[0].state === 'running' && r2.items[0].by === 'newuser' && r2.items[0].duration === null, 'r2 running newuser null')

      // Fails again -> must NOT serve cached r1 details
      srv.state.pipes[0].state = 'failed'
      srv.state.pipes[0].user = 'newuser'
      srv.state.pipes[0].duration = 222
      srv.state.pipes[0].updated = '2026-12-01T10:10:00Z'
      const r3 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(
        r3.items[0].state === 'failed' && r3.items[0].by === 'newuser' && r3.items[0].duration === 222 && r3.items[0].stages.some((s) => s.name === 'new-stage'),
        `r3 must show newuser 222, got ${r3.items[0].by} ${r3.items[0].duration}`
      )

      // Retried and finished again between refreshes (never seen running): updated_at marker invalidates old record
      srv.state.pipes[0].user = 'thirduser'
      srv.state.pipes[0].duration = 333
      srv.state.pipes[0].updated = '2026-12-01T10:20:00Z'
      const r4 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r4.items[0].by === 'thirduser' && r4.items[0].duration === 333, `updated_at change must refresh details, got ${r4.items[0].by} ${r4.items[0].duration}`)
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    // After restart, forced refresh keeps the new details (thirduser 333, not olduser 11)
    srv.state.pipes[0].user = 'thirduser'
    srv.state.pipes[0].duration = 333
    srv.state.pipes[0].updated = '2026-12-01T10:20:00Z'
    const w2 = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      const r5 = await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r5.items[0].by === 'thirduser' && r5.items[0].duration === 333, `after restart must show thirduser 333, got ${r5.items[0].by} ${r5.items[0].duration}`)
    } finally {
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  }

  // Part 2: In-flight fetch racing pipelineAct must not write stale details back
  {
    let t = T0
    const srv = createPipesServer('gitlab', { count: 1, runningCount: 0 })
    srv.state.pipes[0].state = 'failed'
    srv.state.pipes[0].user = 'stale-in-flight'
    srv.state.pipes[0].duration = 11
    srv.state.pipes[0].updated = '2026-12-01T10:00:00Z'
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo('a1-race', remoteUrl, 'gitlab')
    writeCreds([{ origin, token: 'TOK_A1_RACE' }])
    const cacheDir = newCacheDir('a1-race')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      // Hold detail request of an older cold load while pipelineAct runs
      const origOnReq = srv.state.onRequest
      srv.state.onRequest = (entry) => {
        if (entry.path.endsWith('/pipelines/1000')) srv.state.hold = true
        if (origOnReq) origOnReq(entry)
      }
      const detReqP = srv.waitForRequest((e) => e.path.endsWith('/pipelines/1000'))
      detReqP.catch(() => {})
      const oldFetchP = w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      await detReqP
      // Unhold POST only by letting act run immediately; turn off hold for POST and re-hold nothing after releasing old fetch
      srv.state.onRequest = null
      srv.state.hold = false
      srv.state.onAction = () => {
        srv.state.pipes[0].user = 'after-action'
        srv.state.pipes[0].duration = 555
      }
      await w.handlers.git({ op: 'pipelineAct', repo, args: { id: 1000, action: 'retry' } })
      // Now release the older fetch's held detail request so it finishes AFTER pipelineAct
      srv.releaseAll()
      await oldFetchP
      await settlePipes(w)

      // Next forced refresh must fetch/show after-action 555, NOT stale-in-flight 11
      const rAfter = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(rAfter.items[0].by === 'after-action' && rAfter.items[0].duration === 555, `older fetch must not overwrite after pipelineAct, got ${rAfter.items[0].by} ${rAfter.items[0].duration}`)
    } finally {
      srv.releaseAll()
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // Part 3: Bitbucket completed_on marker change refreshes finished steps
  {
    let t = T0
    const srv = createPipesServer('bitbucket', { count: 1, runningCount: 0 })
    srv.state.pipes[0].state = 'failed'
    srv.state.pipes[0].stages = ['Build', 'OldStep']
    srv.state.pipes[0].updated = '2026-12-01T10:00:00Z'
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
    const repo = makeRepo('a1-bb', remoteUrl, 'bitbucket')
    writeCreds([{ origin, token: 'TOK_A1_BB' }])
    const cacheDir = newCacheDir('a1-bb')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0].stages[1].name === 'OldStep', 'initial OldStep cached')

      srv.state.pipes[0].stages = ['Build', 'NewStep']
      srv.state.pipes[0].updated = '2026-12-01T10:15:00Z'
      const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r2.items[0].stages[1].name === 'NewStep', `completed_on change must refresh steps, got ${JSON.stringify(r2.items[0].stages)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }
})

// A2: failed or malformed details answers are never stored as finished pipeline details
await check('A2 failed or malformed details never cached (gitlab & bitbucket)', async () => {
  // (a) GitLab commit title fails once (500) -> not stored; recovery fetches commit title
  {
    let t = T0
    let failCommit = true
    const srv = createPipesServer('gitlab', { count: 1, runningCount: 0 })
    srv.state.pipes[0].commitTitle = 'Real Commit Title'
    srv.state.statusByPath = (p) => (failCommit && /\/repository\/commits\//.test(p) ? { code: 500, body: { message: 'boom' } } : null)
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo('a2a-gl', remoteUrl, 'gitlab')
    writeCreds([{ origin, token: 'TOK_A2A_GL' }])
    const cacheDir = newCacheDir('a2a-gl')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0].commitTitle === '', `expected empty title on commit 500, got ${r1.items[0].commitTitle}`)
      failCommit = false
      const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r2.items[0].commitTitle === 'Real Commit Title', `expected real title after commit recovers, got ${r2.items[0].commitTitle}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // (b) Bitbucket steps answers 200 {"message":"maintenance"} -> bbPipelineSteps throws, nothing cached, jobs view rejects
  {
    let t = T0
    let badSteps = true
    const srv = createPipesServer('bitbucket', { count: 1, runningCount: 0 })
    srv.state.pipes[0].stages = ['Build', 'Deploy']
    srv.state.statusByPath = (p) => (badSteps && /\/steps\/$/.test(p) ? { code: 200, body: { message: 'maintenance' } } : null)
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
    const repo = makeRepo('a2b-bb', remoteUrl, 'bitbucket')
    writeCreds([{ origin, token: 'TOK_A2B_BB' }])
    const cacheDir = newCacheDir('a2b-bb')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(!r1.items[0].stages, `expected no stages when steps answer is maintenance, got ${JSON.stringify(r1.items[0].stages)}`)

      let jobsErr = null
      try {
        await w.handlers.git({ op: 'pipelineJobs', repo, args: { id: r1.items[0].id } })
      } catch (e) {
        jobsErr = e
      }
      assert(jobsErr, 'pipelineJobs must reject on malformed steps response instead of returning []')

      badSteps = false
      const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r2.items[0].stages?.length === 2 && r2.items[0].stages[1].name === 'Deploy', `expected real steps after recovery, got ${JSON.stringify(r2.items[0].stages)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // (c) GitLab pipeline detail answers 200 {"message":"maintenance"} -> not cached; recovery fetches real author/duration
  {
    let t = T0
    let badDetail = true
    const srv = createPipesServer('gitlab', { count: 1, runningCount: 0 })
    srv.state.pipes[0].user = 'realauthor'
    srv.state.pipes[0].duration = 88
    srv.state.statusByPath = (p) => (badDetail && /\/pipelines\/1000$/.test(p) ? { code: 200, body: { message: 'maintenance' } } : null)
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo('a2c-gl', remoteUrl, 'gitlab')
    writeCreds([{ origin, token: 'TOK_A2C_GL' }])
    const cacheDir = newCacheDir('a2c-gl')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0].by === '', `expected empty author on malformed detail, got ${r1.items[0].by}`)
      badDetail = false
      const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r2.items[0].by === 'realauthor' && r2.items[0].duration === 88, `expected real author/duration after recovery, got ${r2.items[0].by} ${r2.items[0].duration}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }
})

// A3: shared forced refresh fails every caller (starter and joiner) when CLI account switches mid-flight
await check('A3 shared forced refresh fails all callers on CLI account switch', async () => {
  let t = T0
  const srv = createPipesServer('github', { count: 4, runningCount: 0 })
  await srv.listen()
  const { apiBase } = providerEnv('github', srv)
  const repo = makeRepo('a3-gh', 'https://github.com/o/r.git', 'github')
  writeCreds()
  const userFile = path.join(W, 'cli-user-a3.txt')
  const cliLog = path.join(W, 'cli-log-a3.jsonl')
  fs.writeFileSync(userFile, 'ana')
  fs.writeFileSync(cliLog, '')
  const countConfigUserEnds = () => {
    const lines = fs.readFileSync(cliLog, 'utf8').split('\n').filter(Boolean)
    let n = 0
    for (const ln of lines) {
      try {
        const obj = JSON.parse(ln)
        if (obj?.event === 'end' && Array.isArray(obj.args) && obj.args[0] === 'config' && obj.args[2] === 'user') n++
      } catch {}
    }
    return n
  }
  const waitConfigUserEnds = (target) =>
    new Promise((resolve) => {
      if (countConfigUserEnds() >= target) return resolve()
      const watcher = fs.watch(cliLog, () => {
        if (countConfigUserEnds() >= target) {
          watcher.close()
          resolve()
        }
      })
    })
  const cacheDir = newCacheDir('a3-gh')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: apiBase,
      FAKE_FORGE_CLI_USER_FILE: userFile,
      FAKE_FORGE_CLI_LOG: cliLog
    }
  })
  try {
    // Prime cache for ana
    const r0 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r0.items.length === 4, 'cached 4 items for ana')
    srv.resetCounts()

    // Two concurrent forced refreshes share one request while CLI switches ana -> bob
    srv.state.hold = true
    const reqP = srv.waitForRequest((e) => e.isList)
    reqP.catch(() => {})
    const p1 = w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    await reqP
    const endsBeforeP2 = countConfigUserEnds()
    const p2 = w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    // Wait until p2 finishes reading CLI user 'ana', then let its exit callback park p2 inside cache.read
    await waitConfigUserEnds(endsBeforeP2 + 1)
    await w.handlers.git({ op: 'status', repo })
    await w.handlers.git({ op: 'status', repo })
    fs.writeFileSync(userFile, 'bob')
    srv.releaseAll()

    const [s1, s2] = await Promise.allSettled([p1, p2])
    assert(srv.listRequests === 1, `expected starter and joiner to share 1 list request, got ${srv.listRequests}`)
    assert(s1.status === 'rejected', `starter caller must reject on CLI switch, got ${s1.status}`)
    assert(s2.status === 'rejected', `joined caller must reject on CLI switch instead of returning ana cache, got ${s2.status}`)
  } finally {
    srv.releaseAll()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// A4: 401 deletes cached copies of that host and login across every machine (pipelines and inbox)
await check('A4 401 deletes login copies on all machines (pipelines & inbox)', async () => {
  let t = T0
  let status = 200
  const server = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://127.0.0.1')
    const gp = u.pathname.replace(/^\/api\/v4/, '')
    const send = (code, body, headers = {}) => {
      rs.writeHead(code, { 'Content-Type': 'application/json', ...headers })
      rs.end(JSON.stringify(body))
    }
    if (status !== 200) return send(status, { message: '401 Unauthorized' })
    if (gp === '/user') return send(200, { username: 'me' })
    if (/\/merge_requests$/.test(gp)) {
      if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
      return send(
        200,
        [
          {
            iid: 1,
            project_id: 42,
            title: 'Shared Login MR',
            author: { username: 'me' },
            state: 'opened',
            web_url: 'https://gitlab.example.test/group/proj/-/merge_requests/1',
            references: { full: 'group/proj!1' },
            source_branch: 'feat',
            target_branch: 'main',
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
            reviewers: [],
            assignees: [],
            head_pipeline: { status: 'success' }
          }
        ],
        { 'x-total': '1' }
      )
    }
    if (/\/approvals$/.test(gp)) return send(200, { approvals_required: 1, approved_by: [], user_has_approved: false })
    if (/^\/projects\/42$/.test(gp)) return send(200, { id: 42, permissions: { project_access: { access_level: 30 } } })
    if (/\/protected_branches$/.test(gp)) return send(200, [])
    if (/\/pipelines$/.test(gp)) {
      return send(200, [{ id: 100, status: 'success', ref: 'main', sha: 'aaa1111', source: 'push', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:01:00Z', web_url: 'http://x/p/100' }])
    }
    if (/\/pipelines\/100$/.test(gp)) return send(200, { id: 100, status: 'success', user: { username: 'me', name: 'Me' }, duration: 60, finished_at: '2026-12-01T10:01:00Z', name: null, tag: false })
    if (/\/pipelines\/100\/jobs$/.test(gp)) return send(200, [{ id: 1, stage: 'test', name: 'test', status: 'success' }])
    if (/\/repository\/commits\//.test(gp)) return send(200, { title: 'Commit A' })
    send(200, [])
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const host = `127.0.0.1:${port}`
  const origin = `http://${host}`
  const apiBase = `${origin}/api/v4`
  const appPath = makeRepo('a4-app', `${origin}/group/proj.git`, 'gitlab')
  const homeA = path.join(W, 'home-a4-a')
  const homeB = path.join(W, 'home-a4-b')
  fs.mkdirSync(homeA, { recursive: true })
  fs.mkdirSync(homeB, { recursive: true })
  const sharedTok = 'SHARED_TOK_A4_REVOKE'
  writeCreds([{ origin, token: sharedTok }], path.join(homeA, '.gitconfig'))
  writeCreds([{ origin, token: sharedTok }], path.join(homeB, '.gitconfig'))
  const cacheDir = newCacheDir('a4-gl')
  const storage = new Map()
  const locA = `ssh://srv-a${appPath}`
  const locB = `ssh://srv-b${appPath}`

  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: {
      GITX_API_KIND: 'gitlab',
      GITX_API_BASE: apiBase,
      FAKE_SSH_HOMES: JSON.stringify({ 'srv-a': homeA, 'srv-b': homeB }),
      FAKE_ORCA_ENVS: JSON.stringify([])
    }
  })
  try {
    // Load pipelines AND inbox on both srv-a and srv-b
    const pA = await w.handlers.git({ op: 'pipelines', repo: locA, args: { all: true } })
    const pB = await w.handlers.git({ op: 'pipelines', repo: locB, args: { all: true } })
    assert(pA.items.length === 1 && pB.items.length === 1, 'both machines cached pipelines')

    const iA = await w.handlers['reviews.list']({ repo: locA })
    const iB = await w.handlers['reviews.list']({ repo: locB })
    assert(iA.items.length === 1 && iB.items.length === 1, 'both machines cached inbox')

    const h = { kind: 'gitlab', host, hostname: '127.0.0.1', protocol: 'http', path: 'group/proj' }
    const ctxB = await w.mod._test.onHost('srv-b', () => w.mod._test.ctxFor(h, null, 'git'))
    const pipeKeyB = JSON.stringify([ctxB.exec, ctxB.host, ctxB.who, 'pipes', 'group/proj'])
    const inboxKeyB = JSON.stringify([ctxB.exec, ctxB.host, ctxB.who, 'list', 'user'])
    assert(w.mod._test.cache.get(pipeKeyB) !== null && w.mod._test.cache.get(inboxKeyB) !== null, 'srv-b entries present before 401')

    // 401 on srv-a must delete srv-b's cached copies too (both pipelines and inbox)
    status = 401
    let errA = null
    try {
      await w.handlers.git({ op: 'pipelines', repo: locA, args: { all: true, fresh: true } })
    } catch (e) {
      errA = e
    }
    assert(errA && /401|not allowed/i.test(errA.message), 'srv-a rejected with 401')
    assert(w.mod._test.cache.get(pipeKeyB) === null, 'srv-b cached pipelines must be deleted on srv-a 401')
    assert(w.mod._test.cache.get(inboxKeyB) === null, 'srv-b cached inbox must be deleted on srv-a 401')

    // Calling pipelines and inbox on srv-b must not return stale cached rows
    let errB = null
    try {
      await w.handlers.git({ op: 'pipelines', repo: locB, args: { all: true } })
    } catch (e) {
      errB = e
    }
    assert(errB && /401|not allowed/i.test(errB.message), 'srv-b pipelines must reject instead of serving stale cache')
    const iB2 = await w.handlers['reviews.list']({ repo: locB })
    assert(iB2.items.length === 0, `srv-b inbox must return 0 items after 401, got ${iB2.items.length}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await new Promise((r) => {
      server.closeAllConnections?.()
      server.close(r)
    })
  }
})

// A5: 401 on one repository or in inbox posts pipelines.changed to every repository of that host and login
await check('A5 401 posts pipelines.changed for all repos on host (pipelines & inbox)', async () => {
  let t = T0
  let status = 200
  const server = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://127.0.0.1')
    const gp = u.pathname.replace(/^\/api\/v4/, '')
    const send = (code, body, headers = {}) => {
      rs.writeHead(code, { 'Content-Type': 'application/json', ...headers })
      rs.end(JSON.stringify(body))
    }
    if (status !== 200) return send(status, { message: '401 Unauthorized' })
    if (gp === '/user') return send(200, { username: 'me' })
    if (/\/merge_requests$/.test(gp)) return send(200, [], { 'x-total': '0' })
    if (/\/pipelines$/.test(gp)) {
      return send(200, [{ id: 100, status: 'success', ref: 'main', sha: 'aaa1111', source: 'push', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:01:00Z', web_url: 'http://x/p/100' }])
    }
    if (/\/pipelines\/100$/.test(gp)) return send(200, { id: 100, status: 'success', user: { username: 'me', name: 'Me' }, duration: 60, finished_at: '2026-12-01T10:01:00Z', name: null, tag: false })
    if (/\/pipelines\/100\/jobs$/.test(gp)) return send(200, [{ id: 1, stage: 'test', name: 'test', status: 'success' }])
    if (/\/repository\/commits\//.test(gp)) return send(200, { title: 'Commit A' })
    send(200, [])
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const origin = `http://127.0.0.1:${port}`
  const apiBase = `${origin}/api/v4`
  const repoA = makeRepo('a5-a', `${origin}/group/proj-a.git`, 'gitlab')
  const repoB = makeRepo('a5-b', `${origin}/group/proj-b.git`, 'gitlab')
  writeCreds([{ origin, token: 'TOK_A5' }])
  const cacheDir = newCacheDir('a5-gl')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo: repoA, args: { all: true } })
    await w.handlers.git({ op: 'pipelines', repo: repoB, args: { all: true } })
    w.posts.length = 0

    // Case 1: repoA hits 401 -> BOTH repoA and repoB get pipelines.changed
    status = 401
    await w.handlers.git({ op: 'pipelines', repo: repoA, args: { all: true, fresh: true } }).catch(() => {})
    const reposPosted1 = w.posts.filter((m) => m.name === 'pipelines.changed').map((m) => m.data?.repo)
    assert(reposPosted1.includes(repoA) && reposPosted1.includes(repoB), `expected both repoA and repoB posted on 401, got ${JSON.stringify(reposPosted1)}`)

    // Recover so block clears
    status = 200
    await w.handlers.git({ op: 'pipelines', repo: repoA, args: { all: true, fresh: true } })
    await w.handlers.git({ op: 'pipelines', repo: repoB, args: { all: true, fresh: true } })
    w.posts.length = 0

    // Case 2: inbox (reviews.list) hits 401 -> BOTH repoA and repoB get pipelines.changed
    status = 401
    await w.handlers['reviews.list']({ repo: repoA, fresh: true })
    const reposPosted2 = w.posts.filter((m) => m.name === 'pipelines.changed').map((m) => m.data?.repo)
    assert(reposPosted2.includes(repoA) && reposPosted2.includes(repoB), `expected both repoA and repoB posted on inbox 401, got ${JSON.stringify(reposPosted2)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await new Promise((r) => {
      server.closeAllConnections?.()
      server.close(r)
    })
  }
})

// A6: GitHub etag cache stores validator + body only when body passes shape validation (pipelines and inbox)
await check('A6 GitHub etag rejects malformed 200 bodies before caching', async () => {
  let t = T0
  let bad = true
  const srv = createPipesServer('github', { count: 2, runningCount: 0 })
  srv.state.statusByPath = (p, rq) => {
    if (p === '/repos/o/r/actions/runs') {
      if (rq.headers['if-none-match'] === 'W/"bad-runs"') return { code: 304, body: '', headers: { ETag: 'W/"bad-runs"' } }
      if (bad) return { code: 200, body: { message: 'maintenance' }, headers: { ETag: 'W/"bad-runs"' } }
      return null
    }
    if (p === '/repos/o/r/pulls/1') {
      if (rq.headers['if-none-match'] === 'W/"bad-pull"') return { code: 304, body: '', headers: { ETag: 'W/"bad-pull"' } }
      if (bad) return { code: 200, body: { message: 'maintenance' }, headers: { ETag: 'W/"bad-pull"' } }
      return { code: 200, body: { number: 1, head: { sha: 'abc123' } }, headers: { ETag: 'W/"ok-pull"' } }
    }
    if (p === '/repos/o/r/pulls/1/reviews') {
      if (bad) return { code: 200, body: { message: 'maintenance' }, headers: { ETag: 'W/"bad-reviews"' } }
      return { code: 200, body: [], headers: { ETag: 'W/"ok-reviews"' } }
    }
    if (p === '/repos/o/r/commits/abc123/check-runs') {
      if (bad) return { code: 200, body: { message: 'maintenance' }, headers: { ETag: 'W/"bad-checks"' } }
      return { code: 200, body: { check_runs: [] }, headers: { ETag: 'W/"ok-checks"' } }
    }
    return null
  }
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('github', srv)
  const repo = makeRepo('a6-gh', remoteUrl, 'github')
  writeCreds([{ origin, token: 'TOK_A6_GH' }])
  const cacheDir = newCacheDir('a6-gh')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'github', GITX_API_BASE: apiBase }
  })
  try {
    // 1. Pipelines: malformed 200 with ETag must fail and NOT store the etag
    let err = null
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    } catch (e) {
      err = e
    }
    assert(err, 'expected malformed runs response to throw')

    // Next call must NOT send If-None-Match: W/"bad-runs" and must succeed when server recovers
    bad = false
    srv.resetCounts()
    const rOk = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(rOk.items.length === 2, 'recovered runs list returned')
    const req = srv.log.find((e) => e.isList)
    assert(!req.headers['if-none-match'], `must not send bad etag, got ${JSON.stringify(req.headers['if-none-match'])}`)

    // 2. Inbox etag endpoints (pull, reviews, check-runs): malformed 200 with ETag must NOT be stored
    bad = true
    const where = { kind: 'github', host, hostname: '127.0.0.1', protocol: 'http', path: 'o/r' }
    const ctx = await w.mod._test.ctxFor(where, null, 'git')
    for (const [apiPath, etagKey] of [
      ['/repos/o/r/pulls/1', 'github:pull:o/r#1'],
      ['/repos/o/r/pulls/1/reviews', 'github:reviews:o/r#1'],
      ['/repos/o/r/commits/abc123/check-runs', 'github:check-runs:o/r@abc123']
    ]) {
      await w.mod._test.forgeApi(where, 'GET', apiPath, { ctx, etagKey })
      const ek = JSON.stringify([ctx.exec, ctx.host, ctx.who, 'etag', etagKey])
      assert(w.mod._test.cache.get(ek) === null, `malformed 200 must not be stored under ${etagKey}`)
    }
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// A8: person's Refresh joining a watch tick that fails with BudgetError retries outside budget.background
await check('A8 user Refresh joining watch tick BudgetError retries as user request', async () => {
  let t = T0
  const srv = createPipesServer('bitbucket', { count: 2, runningCount: 1 })
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
  const repo = makeRepo('a8-bb', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_A8_BB' }])
  const cacheDir = newCacheDir('a8-bb')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
  })
  try {
    // Initial load: pipeline 0 is running
    const r0 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r0.items[0].state === 'running', 'starts running')
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-bb' })

    // Use 699 of 700 hourly background requests so watch tick's list is #700 and its steps request hits BudgetError (#701)
    const who = `local|${host}`
    for (let i = 0; i < 699; i++) {
      await w.mod._test.budget.background(() => w.mod._test.budget.run(host, async () => {}, { who, hourly: 700 }))
    }

    // Server now reports pipeline 0 as passed; hold list request #700 so user Refresh joins the watch tick's in-flight job
    srv.state.pipes[0].state = 'passed'
    srv.state.pipes[0].duration = 77
    srv.state.hold = true
    srv.state.holdListOnly = true
    const reqP = srv.waitForRequest((e) => e.isList)
    reqP.catch(() => {})

    t += 60_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-bb' })
    const tickP = w.mod._test.tickWatch()
    await reqP

    // User clicks Refresh while watch tick is in flight -> wait until refreshP finishes its git checks and joins the watch tick's forced job
    const refreshP = w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    for (let k = 0; k < 6; k++) await w.handlers.git({ op: 'status', repo })

    // Release list #700 -> watch tick's steps request hits #701 BudgetError -> user Refresh must retry outside background and succeed!
    srv.releaseAll()
    const [rUser] = await Promise.all([refreshP, tickP])
    assert(rUser.items[0].state === 'passed', `user Refresh must return passed, got ${rUser.items[0].state}`)
    assert(rUser.cache?.failed === false && rUser.cache?.fromCache === false, `user Refresh must succeed fresh, got ${JSON.stringify(rUser.cache)}`)

    // Part 2 (C4): same scenario when list entry is gone from cache (cache.read rejects with BudgetError instead of returning stale copy)
    srv.state.pipes[0].state = 'running'
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-bb' })
    t += 61 * 60_000 // clear previous hour's budget window
    for (let i = 0; i < 699; i++) {
      await w.mod._test.budget.background(() => w.mod._test.budget.run(host, async () => {}, { who, hourly: 700 }))
    }
    srv.state.pipes[0].state = 'passed'
    srv.state.pipes[0].duration = 88
    srv.state.hold = true
    srv.state.holdListOnly = true
    const reqP2 = srv.waitForRequest((e) => e.isList)
    reqP2.catch(() => {})
    t += 60_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-bb' })
    const tickP2 = w.mod._test.tickWatch()
    await reqP2

    // Remove the cached list entry so cache.read rejects on BudgetError instead of falling back to cached rows
    const ctxBb = await w.mod._test.ctxFor({ kind: 'bitbucket', host, protocol: 'http', path: 'ws/repo' }, null, 'git', repo)
    const listKey = JSON.stringify([ctxBb.exec, ctxBb.host, ctxBb.who, 'pipes', 'ws/repo'])
    w.mod._test.cache.delete(listKey)

    const refreshP2 = w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    for (let k = 0; k < 6; k++) await w.handlers.git({ op: 'status', repo })
    srv.releaseAll()
    const [rUser2] = await Promise.all([refreshP2, tickP2])
    assert(rUser2.items[0].state === 'passed' && rUser2.items[0].duration === 88, `user Refresh without cached copy must still retry and return passed/88, got ${rUser2.items[0]?.state}/${rUser2.items[0]?.duration}`)
    assert(rUser2.cache?.failed === false && rUser2.cache?.fromCache === false, `user Refresh without cached copy must succeed fresh, got ${JSON.stringify(rUser2.cache)}`)
  } finally {
    srv.releaseAll()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// ==================== Phase 5 Fix round 1, Part B (watch and weak checks) ====================

// B1: an older background refresh of an all-finished list cannot stop the watch armed by a newer forced refresh with a running row
await check('B1 older discarded refresh cannot stop watch of newer running list', async () => {
  let t = T0
  let listCalls = 0
  let releaseOldList = null
  const oldListStarted = new Promise((r) => {
    var _unused = r
  })
  void oldListStarted
  let onOldListArrived = null
  const oldListArrivedP = new Promise((r) => {
    onOldListArrived = r
  })
  let runningOnServer = false
  const server = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://127.0.0.1')
    const p = u.pathname.replace(/^\/api\/v4/, '')
    const send = (code, body) => {
      rs.writeHead(code, { 'Content-Type': 'application/json' })
      rs.end(JSON.stringify(body))
    }
    if (/\/pipelines$/.test(p)) {
      listCalls++
      const callNo = listCalls
      const status = runningOnServer ? 'running' : 'success'
      const body = [
        {
          id: 1000,
          status,
          ref: 'main',
          sha: 'aaa1111',
          source: 'push',
          created_at: '2026-12-01T10:00:00Z',
          updated_at: `2026-12-01T10:0${callNo}:00Z`,
          web_url: 'https://gitlab.example.test/g/p/-/pipelines/1000',
          user: { username: 'alice' }
        }
      ]
      if (callNo === 2) {
        // Hold the older due background fetch (all-finished) until the newer forced fetch finishes
        onOldListArrived()
        releaseOldList = () => send(200, body)
        return
      }
      return send(200, body)
    }
    if (/\/pipelines\/1000$/.test(p)) {
      return send(200, { id: 1000, status: runningOnServer ? 'running' : 'success', user: { username: 'alice', name: 'Alice' }, duration: runningOnServer ? null : 20, finished_at: runningOnServer ? null : '2026-12-01T10:01:00Z' })
    }
    if (/\/pipelines\/1000\/jobs$/.test(p)) return send(200, [{ id: 1, name: 'test', stage: 'test', status: runningOnServer ? 'running' : 'success' }])
    if (/\/repository\/commits\//.test(p)) return send(200, { title: 'Commit A' })
    if (/\/pipelines\/1000\/retry$/.test(p)) {
      runningOnServer = true
      return send(201, { id: 1000, status: 'running' })
    }
    send(404, {})
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const origin = 'https://gitlab.b1.test'
  const repo = makeRepo('b1-gl', `${origin}/g/p.git`, 'gitlab')
  writeCreds([{ origin, token: 'TOK_B1_GL' }])
  const cacheDir = newCacheDir('b1-gl')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://127.0.0.1:${port}` }
  })
  try {
    // 1. Cold load: all finished
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items[0].state === 'passed', 'starts passed')
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-b1' })

    // 2. Past maxAge -> due read starts background fetch #2 (all-finished, held on server)
    t += 5_000
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await oldListArrivedP

    // 3. Retry switches server to running and runs newer forced refresh #3 -> stores running & arms watch
    await w.handlers.git({ op: 'pipelineAct', repo, args: { id: 1000, action: 'retry' } })
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    assert(w.mod._test.pipeWatchState(repo)?.hasRunning === true, 'newer forced refresh armed watch')

    // 4. Now release older all-finished background fetch #2 -> cache discards it, watch MUST stay running and armed
    releaseOldList()
    releaseOldList = null
    await settlePipes(w)

    const ws = w.mod._test.pipeWatchState(repo)
    assert(ws?.hasRunning === true && ws?.timerArmed === true, `older discarded refresh must not stop watch, got ${JSON.stringify(ws)}`)
    const beforeTick = listCalls
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-b1' })
    await w.mod._test.tickWatch()
    assert(listCalls === beforeTick + 1, `watch must still tick after older discarded refresh, got ${listCalls - beforeTick} calls`)
  } finally {
    if (releaseOldList) releaseOldList()
    await w.mod._test.stop()
    w.restoreEnv()
    await new Promise((r) => {
      server.closeAllConnections?.()
      server.close(r)
    })
  }
})

// B2: after 401 or 403, repeated panel pings and ticks send 0 background requests
await check('B2 watch stops sending requests on panel pings after 401 and 403 (gitlab)', async () => {
  for (const errCode of [401, 403]) {
    let t = T0
    const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo(`b2-gl-${errCode}`, remoteUrl, 'gitlab')
    writeCreds([{ origin, token: `TOK_B2_${errCode}` }])
    const cacheDir = newCacheDir(`b2-gl-${errCode}`)
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      pipeWatch: null,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-b2' })

      // Server starts answering 401 or 403 -> first watch tick receives the error
      srv.state.listStatus = errCode
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-b2' })
      await w.mod._test.tickWatch()

      // Four panel pings + ticks after the error must send 0 further requests and leave no timer armed
      srv.resetCounts()
      for (let i = 0; i < 4; i++) {
        t += 10_000
        await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-b2' })
        await w.mod._test.tickWatch()
      }
      const ws = w.mod._test.pipeWatchState(repo)
      assert(srv.listRequests === 0, `expected 0 list requests across 4 pings after ${errCode}, got ${srv.listRequests}`)
      assert(!ws?.timerArmed && !ws?.hasRunning, `watch must not re-arm after ${errCode}, got ${JSON.stringify(ws)}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }
})

// W3(b): B2 403 case repeated with cache off: after the denied refresh, three more pings cause no list request
await check('W3(b) watch stops sending requests on panel pings after 403 with cache off (gitlab)', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('w3b-gl-403-off', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_W3B_403' }])
  const w = await startWorker({
    cacheOff: true,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-w3b' })

    // Server starts answering 403 -> watch tick receives the non-limit 403
    srv.state.listStatus = 403
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-w3b' })
    await w.mod._test.tickWatch()

    // Three more pings + ticks after the denied refresh must cause 0 list requests and leave no timer armed
    srv.resetCounts()
    for (let i = 0; i < 3; i++) {
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-w3b' })
      await w.mod._test.tickWatch()
    }
    const ws = w.mod._test.pipeWatchState(repo)
    assert(srv.listRequests === 0, `expected 0 list requests across 3 pings after 403 with cache off, got ${srv.listRequests}`)
    assert(!ws?.timerArmed && !ws?.hasRunning, `watch must not re-arm after 403 with cache off, got ${JSON.stringify(ws)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// B3: silent panel expires at 25s even on 60s Bitbucket watch, and in-flight tick sends no further detail requests once panel hides or expires
await check('B3 timer wakes at panel expiry and in-flight tick stops on hide or expiry', async () => {
  // Part 1: Bitbucket 60s watch wakes at 25s panel expiry instead of waiting 60s
  {
    let t = T0
    const srv = createPipesServer('bitbucket', { count: 2, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
    const repo = makeRepo('b3-bb-expiry', remoteUrl, 'bitbucket')
    writeCreds([{ origin, token: 'TOK_B3_BB' }])
    const cacheDir = newCacheDir('b3-bb-expiry')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      pipeWatch: null,
      env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
    })
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-bb' })
      const ws = w.mod._test.pipeWatchState(repo)
      assert(ws && ws.nextAt === T0 + 60_000, `expected Bitbucket nextAt at +60s, got ${ws?.nextAt - T0}`)
      assert(ws && ws.wakeAt === T0 + 25_000, `expected timer wakeAt at 25s panel expiry, got ${ws?.wakeAt - T0}`)
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // Part 2: GitLab watch tick in flight stops before detail requests when last panel hides OR expires
  for (const mode of ['hide', 'expire']) {
    let t = T0
    const srv = createPipesServer('gitlab', { count: 5, runningCount: 3 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo(`b3-gl-${mode}`, remoteUrl, 'gitlab')
    writeCreds([{ origin, token: `TOK_B3_${mode}` }])
    const cacheDir = newCacheDir(`b3-gl-${mode}`)
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      pipeWatch: null,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-gl' })

      // Start a tick and hold only the list request
      srv.resetCounts()
      srv.state.hold = true
      srv.state.holdListOnly = true
      const reqP = srv.waitForRequest((e) => e.isList)
      reqP.catch(() => {})
      t += 15_000
      const tickP = w.mod._test.tickWatch()
      await reqP

      if (mode === 'hide') {
        await w.handlers['pipelines.watch']({ repo, visible: false, id: 'tab-gl' })
      } else {
        // Advance past 25s since the last ping at T0 so the silent panel has expired
        t = T0 + 26_000
      }

      srv.releaseAll()
      await tickP
      const detailReqs = srv.totalRequests - srv.listRequests
      assert(detailReqs === 0, `expected 0 further detail requests after ${mode}, got ${detailReqs} (${JSON.stringify(srv.log.map((e) => e.path))})`)
      // Cached entry must remain healthy (not flipped to failed: true)
      const rAfter = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(rAfter.cache?.failed === false, `cancelled watch tick must not mark cache failed on ${mode}`)
    } finally {
      srv.releaseAll()
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }
})

// B4: closing and reopening a tab while an old tick is in flight does not orphan the new watch or duplicate timers
await check('B4 closing and reopening tab during tick does not orphan new watch', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('b4-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_B4_GL' }])
  const cacheDir = newCacheDir('b4-gl')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    const baseTimers = w.mod._test.activeTimerCount
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })

    // Start tick on watch #1 and hold it on the server
    srv.state.hold = true
    const reqP = srv.waitForRequest((e) => e.isList)
    reqP.catch(() => {})
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-1' })
    const tickP = w.mod._test.tickWatch()
    await reqP

    // Close tab (deletes watch #1) and reopen tab (creates watch #2 with 1 watch timer)
    await w.handlers['pipelines.watch']({ repo, visible: false, id: 'tab-1' })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-2' })
    assert(w.mod._test.activeTimerCount === baseTimers + 1, `expected 1 watch timer after reopen, got ${w.mod._test.activeTimerCount - baseTimers}`)

    // Release old tick #1 -> its cleanup must NOT delete watch #2 or leave an orphan timer
    srv.releaseAll()
    await tickP
    assert(w.mod._test.pipeWatchState(repo) !== null, 'old tick cleanup must not delete reopened watch from pipeWatches')
    assert(w.mod._test.activeTimerCount === baseTimers + 1, `expected 1 watch timer after old tick ends, got ${w.mod._test.activeTimerCount - baseTimers}`)

    // One more ping must reuse watch #2 and NOT create a second timer
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-2' })
    assert(w.mod._test.activeTimerCount === baseTimers + 1, `expected still 1 watch timer after ping, got ${w.mod._test.activeTimerCount - baseTimers}`)

    // Closing tab #2 must clear the single timer cleanly
    await w.handlers['pipelines.watch']({ repo, visible: false, id: 'tab-2' })
    assert(w.mod._test.pipeWatchState(repo) === null && w.mod._test.activeTimerCount === baseTimers, `expected 0 watch timers after closing reopened tab, got ${w.mod._test.activeTimerCount - baseTimers}`)
  } finally {
    srv.releaseAll()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// B5: watch tick joins an already in-flight background refresh instead of starting a second forced job, and starts one when none is in flight regardless of age
await check('B5 watch tick joins in-flight background refresh without duplicating', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 3, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('b5-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_B5_GL' }])
  const cacheDir = newCacheDir('b5-gl')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-b5' })

    // Advance past 15s (so both due-read maxAge=4s and watch interval=15s are due)
    srv.resetCounts()
    srv.state.hold = true
    const reqP = srv.waitForRequest((e) => e.isList)
    reqP.catch(() => {})
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-b5' })

    // Due read starts a background refresh (held on server)
    const rDue = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(rDue.cache?.fromCache === true, 'due read returned cached copy')
    await reqP

    // Watch tick runs while that background refresh is in flight -> must join it (1 list request total, not 2)
    srv.state.pipes[0].state = 'passed'
    const tickP = w.mod._test.tickWatch()
    for (let k = 0; k < 5; k++) await w.handlers.git({ op: 'status', repo })
    srv.releaseAll()
    await tickP
    await settlePipes(w)
    assert(srv.listRequests === 1, `expected watch tick to join in-flight bg refresh (1 list request), got ${srv.listRequests}`)

    // Verify watch still starts a refresh when none is in flight even if list age < 4s maxAge
    srv.state.pipes[0].state = 'running'
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    srv.resetCounts()
    // Advance only 1s after a fresh read while watch interval is due? Use pipeWatch=500 below or advance clock carefully:
    // Actually re-verify with a short watch interval (< 4s PIPE_MAX_AGE)
  } finally {
    srv.releaseAll()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }

  // Part 2: when no refresh is in flight, watch tick starts one even when list age < 4s maxAge
  {
    let t2 = T0
    const srv2 = createPipesServer('gitlab', { count: 2, runningCount: 1 })
    await srv2.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv2)
    const repo2 = makeRepo('b5-gl-young', remoteUrl, 'gitlab')
    writeCreds([{ origin, token: 'TOK_B5_GL2' }])
    const cacheDir2 = newCacheDir('b5-gl-young')
    const w2 = await startWorker({
      cacheDir: cacheDir2,
      clock: () => t2,
      pipeWatch: 1000,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      await w2.handlers.git({ op: 'pipelines', repo: repo2, args: { all: true } })
      await w2.handlers['pipelines.watch']({ repo: repo2, visible: true, id: 'tab-young' })
      srv2.resetCounts()
      t2 += 1000 // < 4000ms PIPE_MAX_AGE, but watch interval (1000ms) is due and nothing is in flight
      await w2.mod._test.tickWatch()
      assert(srv2.listRequests === 1, `expected watch tick to fetch when idle even if age < maxAge, got ${srv2.listRequests}`)
    } finally {
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv2.close()
    }
  }
})

// ==================== Phase 5 Fix round 2 (C1 to C6) ====================

// C1: in-flight request on machine B after a final 401 on machine A returns nothing and writes nothing (pipelines + etag + inbox)
await check('C1 in-flight request on machine B after 401 on machine A returns and writes nothing (pipelines & inbox)', async () => {
  // Part 1: GitHub pipelines (list + etag validator) across srv-a and srv-b
  {
    let t = T0
    let ghReqCount = 0
    let releaseB = null
    let onBArrived = null
    const bArrivedP = new Promise((r) => {
      onBArrived = r
    })
    let fail401 = false
    const srv = http.createServer((rq, rs) => {
      const u = new URL(rq.url, 'http://127.0.0.1')
      const send = (code, body, headers = {}) => {
        rs.writeHead(code, { 'Content-Type': 'application/json', ...headers })
        rs.end(JSON.stringify(body))
      }
      if (u.pathname === '/repos/o/r/actions/runs') {
        ghReqCount++
        if (fail401) return send(401, { message: 'Bad credentials' })
        const body = {
          workflow_runs: [
            {
              id: 500 + ghReqCount,
              name: 'CI',
              display_title: `Run ${ghReqCount}`,
              status: 'completed',
              conclusion: 'success',
              head_branch: 'main',
              head_sha: 'abc1111',
              event: 'push',
              actor: { login: 'ann' },
              run_started_at: '2026-12-01T10:00:00Z',
              created_at: '2026-12-01T10:00:00Z',
              updated_at: '2026-12-01T10:01:00Z',
              html_url: 'https://github.com/o/r/actions/runs/501'
            }
          ]
        }
        const etag = `W/"c1-v${ghReqCount}"`
        if (ghReqCount === 2) {
          onBArrived()
          releaseB = () => send(200, body, { ETag: etag })
          return
        }
        return send(200, body, { ETag: etag })
      }
      send(404, {})
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    const origin = 'https://github.com'
    const appPath = makeRepo('c1-gh', `${origin}/o/r.git`, 'github')
    const homeA = path.join(W, 'home-c1-gh-a')
    const homeB = path.join(W, 'home-c1-gh-b')
    fs.mkdirSync(homeA, { recursive: true })
    fs.mkdirSync(homeB, { recursive: true })
    writeCreds([{ origin, token: 'TOK_C1_GH_SHARED' }], path.join(homeA, '.gitconfig'))
    writeCreds([{ origin, token: 'TOK_C1_GH_SHARED' }], path.join(homeB, '.gitconfig'))
    const cacheDir = newCacheDir('c1-gh')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      env: {
        GITX_API_KIND: 'github',
        GITX_API_BASE: `http://127.0.0.1:${port}`,
        FAKE_SSH_HOMES: JSON.stringify({ 'srv-a': homeA, 'srv-b': homeB }),
        FAKE_ORCA_ENVS: JSON.stringify([])
      }
    })
    try {
      const locA = `ssh://srv-a${appPath}`
      const locB = `ssh://srv-b${appPath}`
      // Prime srv-b cache & etag
      const r0 = await w.handlers.git({ op: 'pipelines', repo: locB, args: { all: true } })
      assert(r0.items.length === 1, 'primed srv-b pipelines')
      const ctxB = await w.mod._test.onHost('srv-b', () =>
        w.mod._test.ctxFor({ kind: 'github', host: 'github.com', protocol: 'https', path: 'o/r' }, null, 'git', appPath)
      )
      const listKeyB = JSON.stringify([ctxB.exec, ctxB.host, ctxB.who, 'pipes', 'o/r'])
      const etagKeyB = JSON.stringify([ctxB.exec, ctxB.host, ctxB.who, 'etag', 'pipes:o/r'])
      assert(w.mod._test.cache.get(etagKeyB) !== null, 'etag stored for srv-b')

      // Start forced refresh #2 on srv-b and hold it on the server
      const pB = w.handlers.git({ op: 'pipelines', repo: locB, args: { all: true, fresh: true } })
      await bArrivedP

      // While srv-b's request is in flight, srv-a gets 401 -> blocks host+login across machines
      fail401 = true
      let errA = null
      try {
        await w.handlers.git({ op: 'pipelines', repo: locA, args: { all: true, fresh: true } })
      } catch (e) {
        errA = e
      }
      assert(errA, 'srv-a must reject with 401')

      // Release srv-b's earlier 200+ETag response: must NOT return rows and must NOT write back list or etag!
      releaseB()
      releaseB = null
      let errB = null
      let resB = null
      try {
        resB = await pB
      } catch (e) {
        errB = e
      }
      assert(errB, `in-flight srv-b pipelines must reject after srv-a 401 instead of returning ${JSON.stringify(resB?.items?.length)} rows`)
      assert(w.mod._test.cache.get(listKeyB) === null, 'in-flight srv-b must not write list cache back after srv-a 401')
      assert(w.mod._test.cache.get(etagKeyB) === null, 'in-flight srv-b must not write deleted etag back after srv-a 401')
    } finally {
      if (releaseB) releaseB()
      await w.mod._test.stop()
      w.restoreEnv()
      await new Promise((r) => {
        srv.closeAllConnections?.()
        srv.close(r)
      })
    }
  }

  // Part 2: GitLab inbox across srv-a and srv-b
  {
    let t = T0
    let releaseB = null
    let onBArrived = null
    const bArrivedP = new Promise((r) => {
      onBArrived = r
    })
    let holdFirstMr = true
    let fail401 = false
    const srv = http.createServer((rq, rs) => {
      const u = new URL(rq.url, 'http://127.0.0.1')
      const gp = u.pathname.replace(/^\/api\/v4/, '')
      const send = (code, body, headers = {}) => {
        rs.writeHead(code, { 'Content-Type': 'application/json', ...headers })
        rs.end(JSON.stringify(body))
      }
      if (fail401) return send(401, { message: '401 Unauthorized' })
      if (gp === '/user') return send(200, { username: 'me' })
      if (/\/merge_requests$/.test(gp)) {
        if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
        const body = [
          {
            iid: 7,
            project_id: 42,
            title: 'In-flight B MR',
            author: { username: 'me' },
            state: 'opened',
            web_url: 'https://gitlab.c1.test/g/p/-/merge_requests/7',
            references: { full: 'g/p!7' },
            source_branch: 'f1',
            target_branch: 'main',
            created_at: '2026-12-01T10:00:00Z',
            updated_at: '2026-12-01T10:00:00Z',
            reviewers: [],
            assignees: []
          }
        ]
        if (holdFirstMr && u.searchParams.get('author_username')) {
          holdFirstMr = false
          onBArrived()
          releaseB = () => send(200, body, { 'x-total': '1' })
          return
        }
        return send(200, [], { 'x-total': '0' })
      }
      if (/\/projects\/42\/merge_requests\/7$/.test(gp)) return send(200, { iid: 7, sha: 'aaa', updated_at: '2026-12-01T10:00:00Z' })
      if (/\/approvals$/.test(gp)) return send(200, { approvals_required: 1, approved_by: [], user_has_approved: false })
      if (/\/projects\/42$/.test(gp)) return send(200, { id: 42, permissions: { project_access: { access_level: 30 } } })
      if (/\/protected_branches$/.test(gp)) return send(200, [])
      send(200, [])
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    const origin = 'https://gitlab.c1.test'
    const appPath = makeRepo('c1-gl', `${origin}/g/p.git`, 'gitlab')
    const homeA = path.join(W, 'home-c1-gl-a')
    const homeB = path.join(W, 'home-c1-gl-b')
    fs.mkdirSync(homeA, { recursive: true })
    fs.mkdirSync(homeB, { recursive: true })
    writeCreds([{ origin, token: 'TOK_C1_GL_SHARED' }], path.join(homeA, '.gitconfig'))
    writeCreds([{ origin, token: 'TOK_C1_GL_SHARED' }], path.join(homeB, '.gitconfig'))
    const cacheDir = newCacheDir('c1-gl')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      env: {
        GITX_API_KIND: 'gitlab',
        GITX_API_BASE: `http://127.0.0.1:${port}`,
        FAKE_SSH_HOMES: JSON.stringify({ 'srv-a': homeA, 'srv-b': homeB }),
        FAKE_ORCA_ENVS: JSON.stringify([])
      }
    })
    try {
      const locA = `ssh://srv-a${appPath}`
      const locB = `ssh://srv-b${appPath}`
      const pInboxB = w.handlers['reviews.list']({ repo: locB, fresh: true })
      await bArrivedP

      // srv-a gets 401 while srv-b inbox fetch is in flight
      fail401 = true
      await w.handlers['reviews.list']({ repo: locA, fresh: true })

      // Release srv-b's earlier 200 response: must return 0 items, report error, and write nothing to cache
      releaseB()
      releaseB = null
      const rInboxB = await pInboxB
      assert(rInboxB.items.length === 0, `in-flight srv-b inbox must return 0 items after srv-a 401, got ${rInboxB.items.length}`)
      assert((rInboxB.errors || []).length > 0, `in-flight srv-b inbox must report 401 error, got ${JSON.stringify(rInboxB.errors)}`)
      const ctxGlB = await w.mod._test.onHost('srv-b', () =>
        w.mod._test.ctxFor({ kind: 'gitlab', host: 'gitlab.c1.test', protocol: 'https', path: 'g/p' }, null, 'git', appPath)
      )
      const inboxAuthorKeyB = JSON.stringify([ctxGlB.exec, ctxGlB.host, ctxGlB.who, 'list', 'author'])
      assert(w.mod._test.cache.get(inboxAuthorKeyB) === null, 'in-flight srv-b inbox must not write list back to cache after srv-a 401')
    } finally {
      if (releaseB) releaseB()
      await w.mod._test.stop()
      w.restoreEnv()
      await new Promise((r) => {
        srv.closeAllConnections?.()
        srv.close(r)
      })
    }
  }
})

// C2: unknown CLI identity does not share in-flight commit titles across concurrent list fetches, while still deduping within one fetch
await check('C2 unknown CLI identity shares in-flight commit title only inside one list fetch', async () => {
  let t = T0
  let commitCalls = 0
  let detailCalls = 0
  let releaseCommit1 = null
  let onCommit1Arrived = null
  const commit1ArrivedP = new Promise((r) => {
    onCommit1Arrived = r
  })
  let onDetail3Arrived = null
  const detail3ArrivedP = new Promise((r) => {
    onDetail3Arrived = r
  })
  const srv = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://127.0.0.1')
    const gp = u.pathname.replace(/^\/api\/v4/, '')
    const send = (code, body) => {
      rs.writeHead(code, { 'Content-Type': 'application/json' })
      rs.end(JSON.stringify(body))
    }
    if (/\/pipelines$/.test(gp)) {
      return send(200, [
        { id: 1001, status: 'success', ref: 'main', sha: 'sharedsha1', source: 'push', created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:01:00Z', web_url: 'https://gitlab.c2.test/g/p/-/pipelines/1001', user: { username: 'a' } },
        { id: 1000, status: 'success', ref: 'main', sha: 'sharedsha1', source: 'push', created_at: '2026-12-01T09:50:00Z', updated_at: '2026-12-01T09:51:00Z', web_url: 'https://gitlab.c2.test/g/p/-/pipelines/1000', user: { username: 'a' } }
      ])
    }
    if (/\/pipelines\/\d+$/.test(gp)) {
      detailCalls++
      if (detailCalls === 3) onDetail3Arrived()
      const id = +gp.match(/\/pipelines\/(\d+)$/)[1]
      return send(200, { id, status: 'success', user: { username: 'a', name: 'A' }, duration: 10, finished_at: '2026-12-01T10:01:00Z' })
    }
    if (/\/pipelines\/\d+\/jobs$/.test(gp)) return send(200, [{ id: 1, name: 'build', stage: 'build', status: 'success' }])
    if (/\/repository\/commits\/sharedsha1$/.test(gp)) {
      commitCalls++
      if (commitCalls === 1) {
        onCommit1Arrived()
        releaseCommit1 = () => send(200, { title: 'Account A Secret Commit' })
        return
      }
      return send(200, { title: 'Account B Own Commit' })
    }
    send(404, {})
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const repo = makeRepo('c2-gl', 'https://gitlab.c2.test/g/p.git', 'gitlab')
  writeCreds()
  const cacheDir = newCacheDir('c2-gl')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    env: {
      GIT_CONTROL_GLAB_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'gitlab',
      FAKE_FORGE_URL: `http://127.0.0.1:${port}`,
      GITLAB_TOKEN: 'env-token-unknown-identity'
    }
  })
  try {
    // First list fetch starts and holds on its commit title request (2 pipelines share sharedsha1 -> 1 commit request inside fetch 1)
    const p1 = w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await commit1ArrivedP

    // Second concurrent list fetch with unknown identity must NOT share fetch 1's in-flight commit title
    const p2 = w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    // detailCalls === 3 arrives from p2's Promise.all, proving p2 already invoked commitTitle while commit 1 is still held
    await detail3ArrivedP
    releaseCommit1()
    releaseCommit1 = null
    const [r1, r2] = await Promise.all([p1, p2])
    assert(r1.items[0].commitTitle === 'Account A Secret Commit', `fetch 1 must receive its own title, got ${JSON.stringify(r1.items[0].commitTitle)}`)
    assert(r2.items[0].commitTitle === 'Account B Own Commit', `fetch 2 must not receive fetch 1 title, got ${JSON.stringify(r2.items[0].commitTitle)}`)
    assert(r2.items[1].commitTitle === 'Account B Own Commit', 'within fetch 2, both rows share fetch 2 title')
    assert(commitCalls === 2, `expected 2 commit requests (1 per list fetch, deduped within each), got ${commitCalls}`)
  } finally {
    if (releaseCommit1) releaseCommit1()
    await w.mod._test.stop()
    w.restoreEnv()
    await new Promise((r) => {
      srv.closeAllConnections?.()
      srv.close(r)
    })
  }
})

// C3: GitHub 304 uses the validator/body sent with that request, and an overtaken 200 cannot overwrite the etag cache
await check('C3 GitHub 304 uses sent validator and overtaken 200 cannot overwrite etag', async () => {
  // Part 1: overtaken background 200 with older etag cannot overwrite newer forced 200's etag
  {
    let t = T0
    let reqNo = 0
    let lastInm = null
    let releaseOld = null
    let onOldArrived = null
    const oldArrivedP = new Promise((r) => {
      onOldArrived = r
    })
    const makeRun = (id) => ({
      workflow_runs: [
        {
          id,
          name: 'CI',
          display_title: `Run ${id}`,
          status: 'completed',
          conclusion: 'success',
          head_branch: 'main',
          head_sha: `sha${id}`,
          event: 'push',
          actor: { login: 'ann' },
          run_started_at: '2026-12-01T10:00:00Z',
          created_at: '2026-12-01T10:00:00Z',
          updated_at: '2026-12-01T10:01:00Z',
          html_url: `https://github.com/o/r/actions/runs/${id}`
        }
      ]
    })
    const srv = http.createServer((rq, rs) => {
      const u = new URL(rq.url, 'http://127.0.0.1')
      const send = (code, body, headers = {}) => {
        rs.writeHead(code, { 'Content-Type': 'application/json', ...headers })
        rs.end(JSON.stringify(body))
      }
      if (u.pathname === '/repos/o/r/actions/runs') {
        reqNo++
        lastInm = rq.headers['if-none-match'] || null
        if (reqNo === 1) return send(200, makeRun(101), { ETag: 'W/"v1"' })
        if (reqNo === 2) {
          // Overtaken background refresh: held until request #3 completes, then answers 200 with older W/"v2-old"
          onOldArrived()
          releaseOld = () => send(200, makeRun(102), { ETag: 'W/"v2-old"' })
          return
        }
        if (reqNo === 3) return send(200, makeRun(103), { ETag: 'W/"v3-new"' })
        // Request #4: server answers 304 for whatever validator client sent
        rs.writeHead(304, { ETag: lastInm || 'W/"v3-new"' })
        rs.end()
        return
      }
      send(404, {})
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    const repo = makeRepo('c3-gh-1', 'https://github.com/o/r.git', 'github')
    writeCreds([{ origin: 'https://github.com', token: 'TOK_C3_1' }])
    const cacheDir = newCacheDir('c3-gh-1')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${port}` }
    })
    try {
      // #1 initial load -> 101 / W/"v1"
      const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(r1.items[0].id === 101, 'initial 101')

      // #2 due background refresh starts and holds on server
      t += 10_000
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      await oldArrivedP

      // #3 newer forced refresh succeeds -> 103 / W/"v3-new"
      const r3 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(r3.items[0].id === 103, 'newer forced refresh got 103')

      // Release overtaken #2 (200 with 102 / W/"v2-old"): must NOT overwrite etag W/"v3-new"!
      releaseOld()
      releaseOld = null
      await settlePipes(w)

      // #4 forced refresh -> server replies 304 -> must send W/"v3-new" and return 103 (NOT 102!)
      const r4 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
      assert(lastInm === 'W/"v3-new"', `expected If-None-Match W/"v3-new", got ${lastInm}`)
      assert(r4.items[0].id === 103, `304 after overtaken 200 must return 103, got ${r4.items[0].id}`)
    } finally {
      if (releaseOld) releaseOld()
      await w.mod._test.stop()
      w.restoreEnv()
      await new Promise((r) => {
        srv.closeAllConnections?.()
        srv.close(r)
      })
    }
  }

  // Part 2: 304 uses the body of the validator sent with that request, not a different validator written mid-flight
  {
    let t = T0
    let release304 = null
    let on304Arrived = null
    const arrived304P = new Promise((r) => {
      on304Arrived = r
    })
    const srv = http.createServer((rq, rs) => {
      const u = new URL(rq.url, 'http://127.0.0.1')
      if (u.pathname === '/repos/o/r/actions/runs') {
        if (rq.headers['if-none-match'] === 'W/"sent-a"') {
          on304Arrived()
          release304 = () => {
            rs.writeHead(304, { ETag: 'W/"sent-a"' })
            rs.end()
          }
          return
        }
        rs.writeHead(200, { 'Content-Type': 'application/json', ETag: 'W/"sent-a"' })
        rs.end(JSON.stringify({ workflow_runs: [{ id: 201, status: 'completed' }] }))
        return
      }
      rs.writeHead(404)
      rs.end()
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    writeCreds([{ origin: 'https://github.com', token: 'TOK_C3_2' }])
    const cacheDir = newCacheDir('c3-gh-2')
    const w = await startWorker({
      cacheDir,
      clock: () => t,
      env: { GITX_API_KIND: 'github', GITX_API_BASE: `http://127.0.0.1:${port}` }
    })
    try {
      const where = { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: 'o/r' }
      const ctx = await w.mod._test.ctxFor(where, null, 'git')
      const etagKey = 'pipes:o/r'
      const d1 = await w.mod._test.forgeApi(where, 'GET', '/repos/o/r/actions/runs', { ctx, etagKey })
      assert(d1.workflow_runs[0].id === 201, 'primed 201')

      // Request 2 sends If-None-Match: W/"sent-a"; while held, cache etag is overwritten with W/"other-b" (id 202)
      const p2 = w.mod._test.forgeApi(where, 'GET', '/repos/o/r/actions/runs', { ctx, etagKey })
      await arrived304P
      const ek = JSON.stringify([ctx.exec, ctx.host, ctx.who, 'etag', etagKey])
      w.mod._test.cache.set(ek, { etag: 'W/"other-b"', body: { workflow_runs: [{ id: 202, status: 'completed' }] } }, { at: t })
      release304()
      release304 = null
      const d2 = await p2
      assert(d2.workflow_runs[0].id === 201, `304 for W/"sent-a" must return sent body 201, got ${d2.workflow_runs[0].id}`)
    } finally {
      if (release304) release304()
      await w.mod._test.stop()
      w.restoreEnv()
      await new Promise((r) => {
        srv.closeAllConnections?.()
        srv.close(r)
      })
    }
  }
})

// C5: an obsolete tick's 403 for project A does not stop a new watch for project B, and a superseded fetch's 403 does not clear a newer running watch
await check('C5 obsolete tick 403 does not stop new watch or superseded running list', async () => {
  let t = T0
  let releaseOldA = null
  let onOldAArrived = null
  const oldAArrivedP = new Promise((r) => {
    onOldAArrived = r
  })
  let releaseSupersededB = null
  let onSupersededBArrived = null
  const supersededBArrivedP = new Promise((r) => {
    onSupersededBArrived = r
  })
  let projBCalls = 0
  let holdOldA = false
  let holdFirstSupersededB = false
  const srv = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://127.0.0.1')
    const gp = u.pathname.replace(/^\/api\/v4/, '')
    const send = (code, body) => {
      rs.writeHead(code, { 'Content-Type': 'application/json' })
      rs.end(JSON.stringify(body))
    }
    const isProjA = gp.includes('proj-a')
    const isProjB = gp.includes('proj-b')
    if (/\/pipelines$/.test(gp)) {
      if (isProjA && holdOldA) {
        holdOldA = false
        onOldAArrived()
        releaseOldA = () => send(403, { message: '403 Forbidden' })
        return
      }
      if (isProjB) {
        projBCalls++
        if (holdFirstSupersededB) {
          holdFirstSupersededB = false
          onSupersededBArrived()
          releaseSupersededB = () => send(403, { message: '403 Forbidden' })
          return
        }
      }
      return send(200, [
        {
          id: isProjA ? 1001 : 2001,
          status: 'running',
          ref: 'main',
          sha: isProjA ? 'shaa' : 'shab',
          source: 'push',
          created_at: '2026-12-01T10:00:00Z',
          updated_at: '2026-12-01T10:01:00Z',
          web_url: `https://gitlab.c5.test/g/${isProjA ? 'proj-a' : 'proj-b'}/-/pipelines/1`,
          user: { username: 'me' }
        }
      ])
    }
    if (/\/pipelines\/\d+$/.test(gp)) {
      const id = +gp.match(/\/pipelines\/(\d+)$/)[1]
      return send(200, { id, status: 'running', user: { username: 'me', name: 'Me' }, duration: null, finished_at: null })
    }
    if (/\/pipelines\/\d+\/jobs$/.test(gp)) return send(200, [{ id: 1, name: 'run', stage: 'run', status: 'running' }])
    if (/\/repository\/commits\//.test(gp)) return send(200, { title: 'Commit' })
    send(404, {})
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  const origin = 'https://gitlab.c5.test'
  const repo = makeRepo('c5-gl', `${origin}/g/proj-a.git`, 'gitlab')
  writeCreds([{ origin, token: 'TOK_C5_GL' }])
  const cacheDir = newCacheDir('c5-gl')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: `http://127.0.0.1:${port}` }
  })
  try {
    // Part 1: watch on proj-a starts tick -> close tab -> switch checkout remote to proj-b -> load & watch proj-b -> old proj-a tick returns 403
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-a' })
    holdOldA = true
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-a' })
    const tickOldA = w.mod._test.tickWatch()
    await oldAArrivedP

    await w.handlers['pipelines.watch']({ repo, visible: false, id: 'tab-a' })
    g(repo, 'remote', 'set-url', 'origin', `${origin}/g/proj-b.git`)
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-b' })
    assert(w.mod._test.pipeWatchState(repo)?.timerArmed === true, 'proj-b watch is armed')

    releaseOldA()
    releaseOldA = null
    await tickOldA

    const wsAfterOldA = w.mod._test.pipeWatchState(repo)
    assert(wsAfterOldA?.hasRunning === true && wsAfterOldA?.timerArmed === true, `old proj-a 403 must not stop proj-b watch, got ${JSON.stringify(wsAfterOldA)}`)

    // Part 2: superseded background fetch on proj-b returns 403 AFTER a newer forced fetch on proj-b succeeded
    holdFirstSupersededB = true
    t += 5_000
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    await supersededBArrivedP

    await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    releaseSupersededB()
    releaseSupersededB = null
    await settlePipes(w)

    const wsAfterSuperseded = w.mod._test.pipeWatchState(repo)
    assert(wsAfterSuperseded?.hasRunning === true && wsAfterSuperseded?.timerArmed === true, `superseded 403 must not stop newer running watch, got ${JSON.stringify(wsAfterSuperseded)}`)

    const callsBeforeTick = projBCalls
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-b' })
    await w.mod._test.tickWatch()
    assert(projBCalls === callsBeforeTick + 1, `proj-b watch must still tick after old 403s, got ${projBCalls - callsBeforeTick} calls`)
  } finally {
    if (releaseOldA) releaseOldA()
    if (releaseSupersededB) releaseSupersededB()
    await w.mod._test.stop()
    w.restoreEnv()
    await new Promise((r) => {
      srv.closeAllConnections?.()
      srv.close(r)
    })
  }
})

// C6: malformed Bitbucket step {"values":[{}]} is rejected before storing and on cached read
await check('C6 malformed Bitbucket step without uuid or state rejected on fetch and cached read', async () => {
  let t = T0
  let badStep = true
  const srv = createPipesServer('bitbucket', { count: 1, runningCount: 0 })
  srv.state.pipes[0].stages = ['Build']
  srv.state.statusByPath = (p) => (badStep && /\/steps\/$/.test(p) ? { code: 200, body: { values: [{}] } } : null)
  await srv.listen()
  const { host, origin, apiBase, remoteUrl } = providerEnv('bitbucket', srv)
  const repo = makeRepo('c6-bb', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_C6_BB' }])
  const cacheDir = newCacheDir('c6-bb')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(!r1.items[0].stages, `expected no stages when step lacks uuid/state, got ${JSON.stringify(r1.items[0].stages)}`)

    let jobsErr = null
    try {
      await w.handlers.git({ op: 'pipelineJobs', repo, args: { id: r1.items[0].id } })
    } catch (e) {
      jobsErr = e
    }
    assert(jobsErr, 'pipelineJobs must reject malformed step {"values":[{}]} instead of returning ~undefined id')

    // Server recovers -> valid steps fetched and cached
    badStep = false
    const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    assert(r2.items[0].stages?.length === 1 && r2.items[0].stages[0].name === 'Build', `expected recovered stages, got ${JSON.stringify(r2.items[0].stages)}`)

    // Plant malformed steps directly in the cached pipe record -> both pipelines and pipelineJobs must reject it and re-fetch valid steps
    const ctxBb = await w.mod._test.ctxFor({ kind: 'bitbucket', host, protocol: 'http', path: 'ws/repo' }, null, 'git', repo)
    const pk = JSON.stringify([ctxBb.exec, ctxBb.host, ctxBb.who, 'pipe', `ws/repo#${r2.items[0].id}`])
    const existing = w.mod._test.cache.get(pk)?.value
    assert(existing, 'pipe record cached after valid fetch')
    w.mod._test.cache.set(pk, { ...existing, extra: { steps: [{}], title: existing.extra.title } }, { at: t })

    const jobs = await w.handlers.git({ op: 'pipelineJobs', repo, args: { id: r2.items[0].id } })
    assert(jobs.length === 1 && !String(jobs[0].id).endsWith('~undefined'), `pipelineJobs must not reuse malformed cached step, got ${JSON.stringify(jobs)}`)

    // Re-plant malformed steps and verify pipelines forced refresh also refuses to reuse it
    w.mod._test.cache.set(pk, { ...existing, extra: { steps: [{ uuid: '{s1}' }], title: existing.extra.title } }, { at: t })
    srv.resetCounts()
    const r3 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    assert(r3.items[0].stages?.[0]?.state === 'passed', `expected re-fetched valid stage state, got ${JSON.stringify(r3.items[0].stages)}`)
    assert(srv.totalRequests - srv.listRequests >= 1, 'expected steps re-fetched when cached record had malformed step')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// R1 bitbucketSteps cleared during its first request must not write login metadata on the steps call
await check('R1 Bitbucket pipelineJobs cleared during first request writes no login metadata', async () => {
  let t = T0
  const srv = createPipesServer('bitbucket', { count: 1, runningCount: 0 })
  await srv.listen()
  const { apiBase, remoteUrl, origin } = providerEnv('bitbucket', srv)
  const repo = makeRepo('r1-bb-steps', remoteUrl, 'bitbucket')
  writeCreds([{ origin, token: 'TOK_R1_BB' }])
  const cacheDir = newCacheDir('r1-bb-steps')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'bitbucket', GITX_API_BASE: apiBase }
  })
  const countRows = () => {
    const db = new DatabaseSync(path.join(cacheDir, 'cache-v1.sqlite'))
    try {
      return db.prepare('SELECT count(*) AS n FROM entries').get().n
    } finally {
      db.close()
    }
  }
  try {
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    const uuid = r1.items[0].id
    assert(countRows() > 0, 'expected cached entries before clear')

    srv.resetCounts()
    srv.state.hold = true
    const firstReqP = srv.waitForRequest((e) => /\/pipelines\/[^/]+$/.test(e.path))
    const jobsP = w.handlers.git({ op: 'pipelineJobs', repo, args: { id: uuid } })
    await new Promise((resolve, reject) => {
      let done = false
      const finish = (fn, v) => {
        if (done) return
        done = true
        fn(v)
      }
      firstReqP.then(() => finish(resolve), (e) => finish(reject, e))
      jobsP.then(
        (v) => finish(reject, new Error(`pipelineJobs settled before reaching gate: ${JSON.stringify(v?.length ?? v)}`)),
        (e) => finish(reject, new Error(`pipelineJobs rejected before reaching gate: ${e?.message || e}`))
      )
    })

    await w.commands.clearCache()
    assert(countRows() === 0, 'expected 0 entries immediately after clearCache')
    srv.releaseAll()

    const res = await jobsP.then(
      (v) => ({ ok: true, v }),
      (e) => ({ ok: false, e })
    )
    assert(countRows() === 0, `expected 0 entries after pre-clear bitbucketSteps resumed, got ${countRows()}`)
    const stepsCalls = srv.log.filter((e) => e.path.endsWith('/steps/'))
    assert(stepsCalls.length === 0, `expected 0 post-clear /steps/ calls, got ${stepsCalls.length}`)
    assert(!res.ok, `expected pre-clear pipelineJobs to abort after clearCache, got ${JSON.stringify(res.v?.length)}`)
  } finally {
    srv.releaseAll()
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// C3 cache on with no cache identity (CLI + env token): unchanged ticks post nothing
await check('C3 no cache identity: unchanged watch ticks post nothing', async () => {
  let t = T0
  const srv = createPipesServer('github', { count: 1, runningCount: 1 })
  await srv.listen()
  const { apiBase } = providerEnv('github', srv)
  const repo = makeRepo('c3-noid-unchanged', 'https://github.com/o/r.git', 'github')
  writeCreds()
  const cacheDir = newCacheDir('c3-noid-unchanged')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: apiBase,
      FAKE_FORGE_CLI_USER: 'ana',
      GH_TOKEN: 'tok-c3-noid-1'
    }
  })
  try {
    assert(w.mod._test.cache !== null, 'expected cache to be enabled')
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items[0]?.state === 'running', `expected running initially, got ${r1.items[0]?.state}`)
    const wa = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-noid-u' })
    assert(wa?.ok === true && wa.at === null, `expected at: null with no cache identity, got ${JSON.stringify(wa)}`)

    const reqsBefore = srv.listRequests
    w.posts.length = 0
    for (let tick = 1; tick <= 3; tick++) {
      t += 15_000
      await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-noid-u' })
      await w.mod._test.tickWatch()
    }
    assert(srv.listRequests === reqsBefore + 3, `expected 3 watch list fetches, got ${srv.listRequests - reqsBefore}`)
    const posts = w.posts.filter((p) => p.name === 'pipelines.changed')
    assert(posts.length === 0, `expected 0 pipelines.changed posts when unchanged, got ${JSON.stringify(posts)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// C3 cache on with no cache identity (CLI + env token): running -> passed posts pipelines.changed once
await check('C3 no cache identity: running pipeline finishing posts pipelines.changed once', async () => {
  let t = T0
  const srv = createPipesServer('github', { count: 1, runningCount: 1 })
  await srv.listen()
  const { apiBase } = providerEnv('github', srv)
  const repo = makeRepo('c3-noid-finish', 'https://github.com/o/r.git', 'github')
  writeCreds()
  const cacheDir = newCacheDir('c3-noid-finish')
  const w = await startWorker({
    cacheDir,
    clock: () => t,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: apiBase,
      FAKE_FORGE_CLI_USER: 'ana',
      GH_TOKEN: 'tok-c3-noid-2'
    }
  })
  try {
    assert(w.mod._test.cache !== null, 'expected cache to be enabled')
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items[0]?.state === 'running', `expected running initially, got ${r1.items[0]?.state}`)
    const wa = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-noid-f' })
    assert(wa?.ok === true && wa.at === null, `expected at: null with no cache identity, got ${JSON.stringify(wa)}`)

    srv.state.pipes[0].state = 'passed'
    srv.state.pipes[0].duration = 120
    w.posts.length = 0
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-noid-f' })
    await w.mod._test.tickWatch()

    const changedPosts = w.posts.filter((p) => p.name === 'pipelines.changed' && p.data?.repo === repo)
    assert(changedPosts.length === 1, `expected 1 pipelines.changed post when running finished without cache identity, got ${JSON.stringify(w.posts)}`)

    w.posts.length = 0
    const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r2.items[0]?.state === 'passed', `expected passed after reload, got ${r2.items[0]?.state}`)
    assert(w.posts.filter((p) => p.name === 'pipelines.changed').length === 0, `panel list request must not post pipelines.changed: ${JSON.stringify(w.posts)}`)

    const reqsAfterDone = srv.listRequests
    t += 15_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-c3-noid-f' })
    await w.mod._test.tickWatch()
    assert(srv.listRequests === reqsAfterDone, `expected watch to stop after finish, got ${srv.listRequests - reqsAfterDone} extra list requests`)
    assert(w.posts.filter((p) => p.name === 'pipelines.changed').length === 0, 'unexpected post after pipeline finished')
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// X1: catch-up read after watch answer with newer time uses cacheOnly and never starts a refresh loop
await check('X1 watch catch-up read uses cacheOnly and adds no service request', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 5, runningCount: 0 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('x1-gl', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_X1_GL' }])
  const cacheDir = newCacheDir('x1-gl')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    const r1 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r1.items.length === 5 && r1.cache?.fromCache === false && r1.cache?.stored === true, 'initial load cached')
    const w0 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x1' })
    assert(w0?.ok === true && w0.at === T0, `expected initial watch at ${T0}, got ${JSON.stringify(w0)}`)

    // Advance past PIPE_MAX_AGE (4s), then do one normal read (may refresh once in background)
    t += 10_000
    srv.resetCounts()
    const r2 = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(r2.cache?.fromCache === true && r2.cache?.at === T0, `expected cached read at ${T0}, got ${JSON.stringify(r2.cache)}`)
    let shownAt = r2.cache.at
    await settlePipes(w)
    assert(srv.listRequests === 1, `expected 1 background list refresh from normal read, got ${srv.listRequests}`)
    const reqsAfterFirst = srv.totalRequests

    // Three rounds of watch ping + panel catch-up read (each 10s later, past PIPE_MAX_AGE)
    let catchUpReads = 0
    for (let round = 1; round <= 3; round++) {
      t += 10_000
      const wa = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x1' })
      assert(wa?.ok === true && typeof wa.at === 'number', `round ${round}: expected numeric watch at, got ${JSON.stringify(wa)}`)
      if (wa.at > shownAt) {
        catchUpReads++
        const rCatch = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, cacheOnly: true } })
        assert(rCatch.items?.length === 5, `round ${round}: expected 5 cached items`)
        assert(rCatch.cache?.fromCache === true && rCatch.cache?.at === wa.at, `round ${round}: expected cache.at ${wa.at}, got ${JSON.stringify(rCatch.cache)}`)
        assert(Array.isArray(rCatch.holds), `round ${round}: expected holds array`)
        shownAt = rCatch.cache.at
        await settlePipes(w)
      }
    }
    assert(catchUpReads === 1, `expected exactly 1 catch-up read (round 1 only), got ${catchUpReads}`)
    assert(
      srv.totalRequests === reqsAfterFirst,
      `expected 0 further service requests after first refresh, got ${srv.totalRequests - reqsAfterFirst}`
    )

    // Even an explicit cacheOnly read past PIPE_MAX_AGE starts no refresh, while a normal read still does
    t += 10_000
    const rStillCached = await w.handlers.git({ op: 'pipelines', repo, args: { all: true, cacheOnly: true } })
    await settlePipes(w)
    assert(rStillCached.items?.length === 5 && rStillCached.cache?.fromCache === true, 'explicit cacheOnly read returns cached rows')
    assert(srv.totalRequests === reqsAfterFirst, `explicit cacheOnly read sent ${srv.totalRequests - reqsAfterFirst} request(s)`)

    // cacheOnly still enforces signed-in account checks (401-blocked login rejects)
    srv.state.listStatus = 401
    let err401 = null
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    } catch (e) {
      err401 = e
    }
    assert(err401 && /401|not allowed/i.test(err401.message), '401 blocked login')
    let errCacheOnly = null
    try {
      await w.handlers.git({ op: 'pipelines', repo, args: { all: true, cacheOnly: true } })
    } catch (e) {
      errCacheOnly = e
    }
    assert(errCacheOnly && /401|not allowed/i.test(errCacheOnly.message), `cacheOnly must reject when account is blocked, got ${errCacheOnly?.message}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// X2: visible watch detects external CLI account switch without a service request and drops stale account state
await check('X2 visible watch detects CLI account switch with no service request', async () => {
  // Part 1: GitHub CLI (gh) account switches from ana to bob outside the plugin
  {
    let t = T0
    const srv = createPipesServer('github', { count: 3, runningCount: 0 })
    for (let i = 0; i < srv.state.pipes.length; i++) {
      srv.state.pipes[i].id = 101 + i
      srv.state.pipes[i].commitTitle = `Account A pipeline ${i + 1}`
    }
    await srv.listen()
    const { apiBase } = providerEnv('github', srv)
    const repo = makeRepo('x2-gh', 'https://github.com/o/r.git', 'github')
    writeCreds()
    const userFile = path.join(W, 'cli-user-x2-gh.txt')
    fs.writeFileSync(userFile, 'ana')
    const cacheDir = newCacheDir('x2-gh')
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: {
        GIT_CONTROL_GH_BIN: FAKE_CLI,
        FAKE_FORGE_KIND: 'github',
        FAKE_FORGE_URL: apiBase,
        FAKE_FORGE_CLI_USER_FILE: userFile
      }
    })
    try {
      const rA = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(rA.items.length === 3 && rA.items.every((x) => x.title.startsWith('Account A')), 'initial load has Account A rows')
      assert(rA.cache?.stored === true && typeof rA.cache.at === 'number', `expected stored cache for A, got ${JSON.stringify(rA.cache)}`)

      const waA = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x2' })
      assert(waA?.ok === true && waA.at === rA.cache.at, `expected watch to answer A's time ${rA.cache.at}, got ${JSON.stringify(waA)}`)

      // Switch CLI account to B with no post and switch server rows to B
      fs.writeFileSync(userFile, 'bob')
      for (let i = 0; i < srv.state.pipes.length; i++) {
        srv.state.pipes[i].id = 201 + i
        srv.state.pipes[i].commitTitle = `Account B pipeline ${i + 1}`
      }
      srv.resetCounts()
      t += 30_000

      const waB = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x2' })
      assert(waB?.ok === true && waB.at === null, `expected watch to answer at: null after account switch, got ${JSON.stringify(waB)}`)
      assert(srv.totalRequests === 0, `expected 0 service requests during watch ping, got ${srv.totalRequests}`)

      const rB = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(rB.items.length === 3 && rB.items.every((x) => x.title.startsWith('Account B')), `expected Account B rows, got ${JSON.stringify(rB.items.map((x) => x.title))}`)
      assert(!rB.items.some((x) => x.title.startsWith('Account A')), 'Account A rows leaked into Account B answer')
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }

  // Part 2: GitLab CLI (glab) account switches in config.yml with zero CLI process spawns and zero service requests on ping
  {
    let t = T0
    const srv = createPipesServer('gitlab', { count: 2, runningCount: 0 })
    for (let i = 0; i < srv.state.pipes.length; i++) {
      srv.state.pipes[i].id = 301 + i
      srv.state.pipes[i].commitTitle = `GL Account A ${i + 1}`
    }
    await srv.listen()
    const { host, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo('x2-gl', remoteUrl, 'gitlab')
    writeCreds()
    const glabDir = path.join(W, 'glab-cfg-x2')
    fs.mkdirSync(glabDir, { recursive: true })
    const writeGlabCfg = (user) =>
      fs.writeFileSync(path.join(glabDir, 'config.yml'), `hosts:\n  ${host}:\n    user: ${user}\n    token: dummy\n`)
    writeGlabCfg('ana')
    const cliLog = path.join(W, 'cli-log-x2-gl.jsonl')
    const cacheDir = newCacheDir('x2-gl')
    const storage = new Map()
    const w = await startWorker({
      storage,
      cacheDir,
      clock: () => t,
      env: {
        GIT_CONTROL_GLAB_BIN: FAKE_CLI,
        FAKE_FORGE_KIND: 'gitlab',
        FAKE_FORGE_URL: `http://${host}`,
        GLAB_CONFIG_DIR: glabDir,
        FAKE_FORGE_CLI_LOG: cliLog
      }
    })
    try {
      const rA = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(rA.items.length === 2 && rA.items.every((x) => x.commitTitle.startsWith('GL Account A')), 'initial GL load has Account A rows')
      const waA = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x2-gl' })
      assert(waA?.ok === true && waA.at === rA.cache.at, `expected GL watch at ${rA.cache.at}, got ${JSON.stringify(waA)}`)

      // Switch glab config.yml to bob, clear CLI log and server counts
      writeGlabCfg('bob')
      for (let i = 0; i < srv.state.pipes.length; i++) {
        srv.state.pipes[i].id = 401 + i
        srv.state.pipes[i].sha = `bbb${String(i).padStart(4, '0')}`
        srv.state.pipes[i].commitTitle = `GL Account B ${i + 1}`
      }
      fs.writeFileSync(cliLog, '')
      srv.resetCounts()
      t += 10_000

      const waB = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x2-gl' })
      assert(waB?.ok === true && waB.at === null, `expected GL watch at: null after config switch, got ${JSON.stringify(waB)}`)
      assert(srv.totalRequests === 0, `expected 0 service requests on GL watch ping, got ${srv.totalRequests}`)
      assert(fs.readFileSync(cliLog, 'utf8').trim() === '', `expected 0 glab process starts on watch ping, got: ${fs.readFileSync(cliLog, 'utf8')}`)

      const rB = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
      assert(rB.items.length === 2 && rB.items.every((x) => x.commitTitle.startsWith('GL Account B')), `expected GL Account B rows, got ${JSON.stringify(rB.items.map((x) => x.commitTitle))}`)
      assert(!rB.items.some((x) => x.commitTitle.startsWith('GL Account A')), 'GL Account A rows leaked into Account B answer')
    } finally {
      await w.mod._test.stop()
      w.restoreEnv()
      await srv.close()
    }
  }
})

// X6: visible watch shares one gh config get user lookup per machine and host for 30 seconds; list reads stay fresh
await check('X6 visible watch caches gh config get user for 30 seconds and list reads stay fresh', async () => {
  let t = T0
  const srv = createPipesServer('github', { count: 2, runningCount: 0 })
  for (let i = 0; i < srv.state.pipes.length; i++) {
    srv.state.pipes[i].id = 501 + i
    srv.state.pipes[i].commitTitle = `Ana pipeline ${i + 1}`
  }
  await srv.listen()
  const { apiBase } = providerEnv('github', srv)
  const repo = makeRepo('x6-gh', 'https://github.com/o/r.git', 'github')
  writeCreds()
  const userFile = path.join(W, 'cli-user-x6-gh.txt')
  fs.writeFileSync(userFile, 'ana')
  const cliLog = path.join(W, 'cli-log-x6-gh.jsonl')
  fs.writeFileSync(cliLog, '')
  const countConfigUser = () =>
    fs
      .readFileSync(cliLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e && e.event === 'start' && Array.isArray(e.args) && e.args[0] === 'config' && e.args[1] === 'get' && e.args[2] === 'user').length
  const cacheDir = newCacheDir('x6-gh')
  const storage = new Map()
  const w = await startWorker({
    storage,
    cacheDir,
    clock: () => t,
    pipeWatch: null,
    env: {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: apiBase,
      FAKE_FORGE_CLI_USER_FILE: userFile,
      FAKE_FORGE_CLI_LOG: cliLog
    }
  })
  try {
    const rA = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(rA.items.length === 2 && rA.cache?.stored === true, 'initial load stored Account A rows')

    // Reset CLI log and issue 6 watch pings from 2 surface ids within 30 seconds (first 2 concurrent)
    fs.writeFileSync(cliLog, '')
    const [p1, p2] = await Promise.all([
      w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' }),
      w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-2' })
    ])
    t += 10_000
    const p3 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    const p4 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-2' })
    t += 10_000
    const p5 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    const p6 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-2' })
    for (const p of [p1, p2, p3, p4, p5, p6]) {
      assert(p?.ok === true && p.at === rA.cache.at, `expected cached at ${rA.cache.at}, got ${JSON.stringify(p)}`)
    }
    const within30 = countConfigUser()
    assert(within30 === 1, `expected 1 config get user across 6 pings within 30s, got ${within30}`)

    // After 30 seconds, switch account to bob: next ping runs one more lookup and detects switch
    fs.writeFileSync(userFile, 'bob')
    for (let i = 0; i < srv.state.pipes.length; i++) {
      srv.state.pipes[i].id = 601 + i
      srv.state.pipes[i].commitTitle = `Bob pipeline ${i + 1}`
    }
    t = T0 + 30_000
    const waAfter = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    assert(waAfter?.ok === true && waAfter.at === null, `expected watch to detect switch after 30s, got ${JSON.stringify(waAfter)}`)
    const after30 = countConfigUser()
    assert(after30 === 2, `expected 2 total config get user calls after 30s, got ${after30}`)

    // List read keeps its own fresh lookup even within 30 seconds of a watch lookup
    const rB = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(rB.items.every((x) => x.title.startsWith('Bob')), 'loaded Bob rows')
    // Ping caches Bob for 30 seconds in the watch lookup
    t = T0 + 31_000
    const waBob = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    assert(waBob?.ok === true && waBob.at === rB.cache.at, `expected watch to keep Bob at ${rB.cache.at}, got ${JSON.stringify(waBob)}`)
    fs.writeFileSync(userFile, 'carol')
    for (let i = 0; i < srv.state.pipes.length; i++) {
      srv.state.pipes[i].id = 701 + i
      srv.state.pipes[i].commitTitle = `Carol pipeline ${i + 1}`
    }
    srv.state.pipes[0].state = 'running'
    t = T0 + 35_000
    const beforeList = countConfigUser()
    const rC = await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(countConfigUser() > beforeList, 'list read must run a fresh config get user lookup')
    assert(rC.items.every((x) => x.title.startsWith('Carol')), `expected Carol rows from fresh lookup, got ${JSON.stringify(rC.items.map((x) => x.title))}`)
    // X7: next watch ping within 30 seconds of Bob's watch lookup must not contradict Carol and drop Carol's stored state
    t = T0 + 36_000
    const waCarol = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    assert(waCarol?.ok === true && waCarol.at === rC.cache.at, `X7 expected watch ping to keep Carol at ${rC.cache.at}, got ${JSON.stringify(waCarol)}`)
    const afterCarolPing = countConfigUser()
    t = T0 + 40_000
    const waCarol2 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    assert(waCarol2?.ok === true && waCarol2.at === rC.cache.at, `X7 expected second watch ping to keep Carol at ${rC.cache.at}, got ${JSON.stringify(waCarol2)}`)
    assert(countConfigUser() === afterCarolPing, `X7 expected second ping within 30s to reuse Carol lookup, got ${countConfigUser()} vs ${afterCarolPing}`)

    // F4: a watch tick, cacheOnly read, or same-account read between two pings within 30s must not drop the watch's gh user memo
    t = T0 + 51_000
    await w.mod._test.tickWatch()
    const afterTick = countConfigUser()
    t = T0 + 52_000
    const waAfterTick = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    assert(waAfterTick?.ok === true && waAfterTick.at !== null, `F4 expected ping after watch tick to keep Carol state, got ${JSON.stringify(waAfterTick)}`)
    assert(countConfigUser() === afterTick, `F4 expected ping after watch tick within 30s to start 0 gh config get user calls, got ${countConfigUser() - afterTick}`)

    t = T0 + 53_000
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true, cacheOnly: true } })
    const afterCacheOnly = countConfigUser()
    t = T0 + 54_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    assert(countConfigUser() === afterCacheOnly, `F4 expected ping after cacheOnly read within 30s to start 0 gh config get user calls, got ${countConfigUser() - afterCacheOnly}`)

    t = T0 + 55_000
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    const afterSameRead = countConfigUser()
    t = T0 + 56_000
    await w.handlers['pipelines.watch']({ repo, visible: true, id: 'surf-1' })
    assert(countConfigUser() === afterSameRead, `F4 expected ping after same-account list read within 30s to start 0 gh config get user calls, got ${countConfigUser() - afterSameRead}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// X3: watch reports known: false after restart with cache off or no cache identity, and known: true once loaded
await check('X3 watch reports known false after restart with cache off or no identity', async () => {
  // Part 1: GITX_CACHE=off
  {
    let t = T0
    const srv = createPipesServer('gitlab', { count: 2, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo('x3-off', remoteUrl, 'gitlab')
    writeCreds([{ origin, token: 'TOK_X3_OFF' }])
    const w1 = await startWorker({
      cacheOff: true,
      clock: () => t,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      const r1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-x3' } })
      assert(r1.items[0].state === 'running' && r1.cache?.stored === false, 'worker 1 loaded running uncached list')
      const wa1 = await w1.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x3' })
      assert(wa1?.ok === true && wa1.at === null && wa1.known === true, `expected known: true on worker 1, got ${JSON.stringify(wa1)}`)
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    // Worker restarts with cache off: watch has no state yet -> known: false
    const w2 = await startWorker({
      cacheOff: true,
      clock: () => t,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      const waBefore = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x3' })
      assert(waBefore?.ok === true && waBefore.at === null && waBefore.known === false, `expected known: false after restart, got ${JSON.stringify(waBefore)}`)

      // Panel catches up with one read -> worker now knows the running list and watches it to completion
      const r2 = await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-x3' } })
      assert(r2.items[0].state === 'running', 'worker 2 loaded running list')
      const waAfter = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x3' })
      assert(waAfter?.ok === true && waAfter.at === null && waAfter.known === true, `expected known: true after read, got ${JSON.stringify(waAfter)}`)

      srv.state.pipes[0].state = 'passed'
      w2.posts.length = 0
      t += 15_000
      await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x3' })
      await w2.mod._test.tickWatch()
      assert(w2.posts.some((p) => p.name === 'pipelines.changed' && p.data?.repo === repo), 'worker 2 should post when running pipeline finishes')
    } finally {
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  }

  // Part 2: cache on, no cache identity (GH_TOKEN set)
  {
    let t = T0
    const srv = createPipesServer('github', { count: 2, runningCount: 1 })
    await srv.listen()
    const { apiBase } = providerEnv('github', srv)
    const repo = makeRepo('x3-noid', 'https://github.com/o/r.git', 'github')
    writeCreds()
    const cacheDir = newCacheDir('x3-noid')
    const env = {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: apiBase,
      FAKE_FORGE_CLI_USER: 'ana',
      GH_TOKEN: 'tok-x3-noid'
    }
    const w1 = await startWorker({ cacheDir, clock: () => t, env })
    try {
      const r1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-x3-gh' } })
      assert(r1.items[0].state === 'running' && r1.cache?.stored === false, 'worker 1 unstored with GH_TOKEN')
      const wa1 = await w1.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x3-gh' })
      assert(wa1?.ok === true && wa1.at === null && wa1.known === true, `expected known: true on worker 1 (no id), got ${JSON.stringify(wa1)}`)
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    const w2 = await startWorker({ cacheDir, clock: () => t, env })
    try {
      const waBefore = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x3-gh' })
      assert(waBefore?.ok === true && waBefore.at === null && waBefore.known === false, `expected known: false after restart (no id), got ${JSON.stringify(waBefore)}`)

      await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-x3-gh' } })
      const waAfter = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-x3-gh' })
      assert(waAfter?.ok === true && waAfter.at === null && waAfter.known === true, `expected known: true after read (no id), got ${JSON.stringify(waAfter)}`)
    } finally {
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  }
})

// U1: watch known is per surface after restart without cache
await check('U1 watch known stays false for a second surface after first surface recovers', async () => {
  // Part 1: GITX_CACHE=off
  {
    let t = T0
    const srv = createPipesServer('gitlab', { count: 2, runningCount: 1 })
    await srv.listen()
    const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
    const repo = makeRepo('u1-off', remoteUrl, 'gitlab')
    writeCreds([{ origin, token: 'TOK_U1_OFF' }])
    const w1 = await startWorker({
      cacheOff: true,
      clock: () => t,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      const ra1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-u1-a' } })
      const rb1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-u1-b' } })
      assert(ra1.items[0].state === 'running' && rb1.items[0].state === 'running', 'both surfaces loaded running pipeline on worker 1')
      const wa1 = await w1.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-u1-a' })
      const wb1 = await w1.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-u1-b' })
      assert(wa1?.known === true && wb1?.known === true, `expected both surfaces known on worker 1, got ${JSON.stringify({ wa1, wb1 })}`)
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    // Pipeline finishes while worker restarts with cache off
    srv.state.pipes[0].state = 'passed'
    const w2 = await startWorker({
      cacheOff: true,
      clock: () => t,
      env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
    })
    try {
      const waBefore = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-u1-a' })
      assert(waBefore?.ok === true && waBefore.at === null && waBefore.known === false, `expected surface A known: false after restart, got ${JSON.stringify(waBefore)}`)

      const ra2 = await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-u1-a' } })
      assert(ra2.items[0].state === 'passed', 'surface A recovery read saw finished pipeline')
      const waAfter = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-u1-a' })
      assert(waAfter?.ok === true && waAfter.at === null && waAfter.known === true, `expected surface A known: true after read, got ${JSON.stringify(waAfter)}`)

      // Surface B has not read from this worker run yet: its ping must still answer known: false
      const wbBefore = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-u1-b' })
      assert(wbBefore?.ok === true && wbBefore.at === null && wbBefore.known === false, `expected surface B known: false before its own read, got ${JSON.stringify(wbBefore)}`)

      const rb2 = await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-u1-b' } })
      assert(rb2.items[0].state === 'passed', 'surface B recovery read saw finished pipeline')
      const wbAfter = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-u1-b' })
      assert(wbAfter?.ok === true && wbAfter.at === null && wbAfter.known === true, `expected surface B known: true after its own read, got ${JSON.stringify(wbAfter)}`)
    } finally {
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  }

  // Part 2: cache on, no cache identity (GH_TOKEN set)
  {
    let t = T0
    const srv = createPipesServer('github', { count: 2, runningCount: 1 })
    await srv.listen()
    const { apiBase } = providerEnv('github', srv)
    const repo = makeRepo('u1-noid', 'https://github.com/o/r.git', 'github')
    writeCreds()
    const cacheDir = newCacheDir('u1-noid')
    const env = {
      GIT_CONTROL_GH_BIN: FAKE_CLI,
      FAKE_FORGE_KIND: 'github',
      FAKE_FORGE_URL: apiBase,
      FAKE_FORGE_CLI_USER: 'ana',
      GH_TOKEN: 'tok-u1-noid'
    }
    const w1 = await startWorker({ cacheDir, clock: () => t, env })
    try {
      const ra1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-u1-gh-a' } })
      const rb1 = await w1.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-u1-gh-b' } })
      assert(ra1.cache?.stored === false && rb1.cache?.stored === false, 'both unstored with GH_TOKEN')
    } finally {
      await w1.mod._test.stop()
      w1.restoreEnv()
    }

    srv.state.pipes[0].state = 'passed'
    const w2 = await startWorker({ cacheDir, clock: () => t, env })
    try {
      const ra2 = await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-u1-gh-a' } })
      assert(ra2.items[0].state === 'passed', 'surface A saw finished pipeline (no id)')
      const wbBefore = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-u1-gh-b' })
      assert(wbBefore?.ok === true && wbBefore.at === null && wbBefore.known === false, `expected surface B known: false (no id), got ${JSON.stringify(wbBefore)}`)
      await w2.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-u1-gh-b' } })
      const wbAfter = await w2.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-u1-gh-b' })
      assert(wbAfter?.ok === true && wbAfter.at === null && wbAfter.known === true, `expected surface B known: true after read (no id), got ${JSON.stringify(wbAfter)}`)
    } finally {
      await w2.mod._test.stop()
      w2.restoreEnv()
      await srv.close()
    }
  }
})

// M3: expired watch surfaces are dropped from knownSurfaces without needing visible: false
await check('M3 watch prunes expired surfaces from knownSurfaces after 25s TTL', async () => {
  let t = T0
  const srv = createPipesServer('gitlab', { count: 2, runningCount: 1 })
  await srv.listen()
  const { origin, apiBase, remoteUrl } = providerEnv('gitlab', srv)
  const repo = makeRepo('m3-prune', remoteUrl, 'gitlab')
  writeCreds([{ origin, token: 'TOK_M3' }])
  const w = await startWorker({
    cacheOff: true,
    clock: () => t,
    env: { GITX_API_KIND: 'gitlab', GITX_API_BASE: apiBase }
  })
  try {
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-m3-a' } })
    await w.handlers.git({ op: 'pipelines', repo, args: { all: true, surfaceId: 'tab-m3-b' } })
    const wa0 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-m3-a' })
    const wb0 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-m3-b' })
    assert(wa0?.known === true && wb0?.known === true, `expected both surfaces known initially, got ${JSON.stringify({ wa0, wb0 })}`)

    // Surface A disappears without visible: false; surface B keeps pinging past the 25s TTL
    t += 15_000
    const wb1 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-m3-b' })
    assert(wb1?.known === true, `expected active surface B still known at 15s, got ${JSON.stringify(wb1)}`)

    t += 15_000
    const wb2 = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-m3-b' })
    assert(wb2?.known === true, `expected active surface B still known at 30s, got ${JSON.stringify(wb2)}`)

    // Surface A was pruned from watch.surfaces after 25s -> must no longer be known
    const waExpired = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-m3-a' })
    assert(waExpired?.ok === true && waExpired.at === null && waExpired.known === false, `expected expired surface A known: false after TTL prune, got ${JSON.stringify(waExpired)}`)

    // Single remaining surface expiring on its own late ping is also pruned before re-registering
    await w.handlers['pipelines.watch']({ repo, visible: false, id: 'tab-m3-a' })
    t += 30_000
    const wbExpired = await w.handlers['pipelines.watch']({ repo, visible: true, id: 'tab-m3-b' })
    assert(wbExpired?.ok === true && wbExpired.at === null && wbExpired.known === false, `expected single expired surface B known: false after 30s silence, got ${JSON.stringify(wbExpired)}`)
  } finally {
    await w.mod._test.stop()
    w.restoreEnv()
    await srv.close()
  }
})

// T2: cacheOnly pipelines read and cold pipelines.watch pings never start auth status processes
await check('T2 cacheOnly and cold watch resolve locally only and start no auth status', async () => {
  let t = T0
  const srv = createPipesServer('github', { count: 2, runningCount: 0 })
  await srv.listen()
  const { apiBase } = providerEnv('github', srv)
  // Enterprise hostname with no github/gitlab/bitbucket substring and NO gitcontrol.provider
  const entRepo = makeRepo('t2-ent', 'https://code.corp.example/o/r.git')
  // Recognised gitlab hostname with NO stored via hint and NO git login
  const glRepo = makeRepo('t2-gl', 'https://gitlab.corp.example/o/r.git')
  writeCreds()
  const cliLog = path.join(W, 't2-cli.log')
  fs.writeFileSync(cliLog, '')
  const cliEvents = () =>
    fs
      .readFileSync(cliLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e && e.event === 'start' && Array.isArray(e.args))
  const authStatusStarts = () => cliEvents().filter((e) => e.args[0] === 'auth' && e.args[1] === 'status').length

  const cacheDir = newCacheDir('t2')
  const storage = new Map()
  const env = {
    GIT_CONTROL_GH_BIN: FAKE_CLI,
    GIT_CONTROL_GLAB_BIN: FAKE_CLI,
    FAKE_FORGE_KIND: 'github',
    FAKE_FORGE_URL: apiBase,
    FAKE_FORGE_CLI_USER: 'ana',
    FAKE_FORGE_CLI_LOG: cliLog
  }

  // Part 1: warm enterprise repo once, then expire memo (same worker AND restarted worker with same storage)
  const w1 = await startWorker({ storage, cacheDir, clock: () => t, pipeWatch: null, env })
  let warmAt = 0
  try {
    const warm = await w1.handlers.git({ op: 'pipelines', repo: entRepo, args: { all: true } })
    assert(warm.items.length === 2 && warm.cache?.stored === true, 'enterprise repo warmed into cache')
    warmAt = warm.cache.at
    // Within memo (< 60s): cacheOnly read hits cache without starting auth status
    fs.writeFileSync(cliLog, '')
    t += 10_000
    const hit = await w1.handlers.git({ op: 'pipelines', repo: entRepo, args: { all: true, cacheOnly: true } })
    assert(hit.items.length === 2 && hit.cache?.fromCache === true, `expected cacheOnly hit within memo, got ${JSON.stringify(hit.cache)}`)
    assert(authStatusStarts() === 0, `expected 0 auth status runs within memo, got ${authStatusStarts()}`)

    // After the 60s memo runs out: cacheOnly read still answers cached rows using stored kind + via hint, with 0 auth status runs
    t += 70_000
    fs.writeFileSync(cliLog, '')
    const hitExpired = await w1.handlers.git({ op: 'pipelines', repo: entRepo, args: { all: true, cacheOnly: true } })
    assert(hitExpired.items?.length === 2 && hitExpired.cache?.fromCache === true && hitExpired.cache?.stored === true, `expected cached rows after memo expiry, got ${JSON.stringify(hitExpired)}`)
    assert(authStatusStarts() === 0, `expected 0 auth status runs on expired-memo cacheOnly, got ${authStatusStarts()}`)
  } finally {
    await w1.mod._test.stop()
    w1.restoreEnv()
  }

  // Part 2: restarted worker with the SAME storage and cacheDir (empty memo): enterprise cacheOnly and watch hit cache with 0 auth status runs
  const w2 = await startWorker({ storage, cacheDir, clock: () => t, pipeWatch: null, env })
  try {
    fs.writeFileSync(cliLog, '')
    const hitRestart = await w2.handlers.git({ op: 'pipelines', repo: entRepo, args: { all: true, cacheOnly: true } })
    assert(hitRestart.items?.length === 2 && hitRestart.cache?.fromCache === true && hitRestart.cache?.stored === true, `expected cached rows after worker restart, got ${JSON.stringify(hitRestart)}`)
    const waRestart = await w2.handlers['pipelines.watch']({ repo: entRepo, visible: true, id: 'tab-t2-restart' })
    assert(waRestart?.ok === true && waRestart.at === warmAt && waRestart.known === true, `expected known cached watch after restart, got ${JSON.stringify(waRestart)}`)
    assert(authStatusStarts() === 0, `expected 0 auth status runs after worker restart, got ${authStatusStarts()}`)

    // Recognised hostname with missing hint: cacheOnly and repeated cold watch pings start no auth status
    fs.writeFileSync(cliLog, '')
    const missGl = await w2.handlers.git({ op: 'pipelines', repo: glRepo, args: { all: true, cacheOnly: true } })
    assert(missGl.items === null && missGl.cache?.fromCache === false, `expected cacheOnly miss with missing hint, got ${JSON.stringify(missGl)}`)
    for (let i = 0; i < 3; i++) {
      t += 70_000
      const wa = await w2.handlers['pipelines.watch']({ repo: glRepo, visible: true, id: 'tab-t2-gl' })
      assert(wa?.ok === true && wa.at === null && wa.known === false, `expected unknown watch with missing hint ping ${i + 1}, got ${JSON.stringify(wa)}`)
    }
    assert(authStatusStarts() === 0, `expected 0 auth status runs with missing hint, got ${authStatusStarts()}`)
    assert(cliEvents().length === 0, `expected 0 CLI processes with missing hint, got ${JSON.stringify(cliEvents())}`)
  } finally {
    await w2.mod._test.stop()
    w2.restoreEnv()
  }

  // Part 3: cold worker with nothing stored for enterprise host: cacheOnly answers miss and repeated cold watch pings start 0 processes
  const wCold = await startWorker({ storage: new Map(), cacheDir, clock: () => t, pipeWatch: null, env })
  try {
    fs.writeFileSync(cliLog, '')
    const missCold = await wCold.handlers.git({ op: 'pipelines', repo: entRepo, args: { all: true, cacheOnly: true } })
    assert(missCold.items === null && missCold.cache?.fromCache === false && missCold.cache?.stored === false, `expected cache miss with nothing stored, got ${JSON.stringify(missCold)}`)
    for (let i = 0; i < 3; i++) {
      t += 70_000
      const wa = await wCold.handlers['pipelines.watch']({ repo: entRepo, visible: true, id: 'tab-t2-ent' })
      assert(wa?.ok === true && wa.at === null && wa.known === false, `expected unknown watch with nothing stored ping ${i + 1}, got ${JSON.stringify(wa)}`)
    }
    assert(authStatusStarts() === 0, `expected 0 auth status runs with nothing stored, got ${authStatusStarts()}`)
    assert(cliEvents().length === 0, `expected 0 CLI processes with nothing stored, got ${JSON.stringify(cliEvents())}`)
  } finally {
    await wCold.mod._test.stop()
    wCold.restoreEnv()
  }

  // Part 4: recognised hostname with unusable 'git' hint (no saved Git login): still starts no auth status
  const storageBadHint = new Map([['via', { 'local|gitlab.corp.example': 'git' }]])
  const w3 = await startWorker({ storage: storageBadHint, cacheDir, clock: () => t, pipeWatch: null, env })
  try {
    fs.writeFileSync(cliLog, '')
    const missBad = await w3.handlers.git({ op: 'pipelines', repo: glRepo, args: { all: true, cacheOnly: true } })
    assert(missBad.items === null && missBad.cache?.fromCache === false, `expected cacheOnly miss with unusable git hint, got ${JSON.stringify(missBad)}`)
    for (let i = 0; i < 2; i++) {
      t += 70_000
      const wa = await w3.handlers['pipelines.watch']({ repo: glRepo, visible: true, id: 'tab-t2-bad' })
      assert(wa?.ok === true && wa.at === null && wa.known === false, `expected unknown watch with unusable git hint ping ${i + 1}, got ${JSON.stringify(wa)}`)
    }
    assert(authStatusStarts() === 0, `expected 0 auth status runs with unusable git hint, got ${authStatusStarts()}`)
    assert(cliEvents().length === 0, `expected 0 CLI processes with unusable git hint, got ${JSON.stringify(cliEvents())}`)
  } finally {
    await w3.mod._test.stop()
    w3.restoreEnv()
    await srv.close()
  }
})

try {
  fs.rmSync(W, { recursive: true, force: true })
} catch {}
console.log(fails ? `pipelines-cache: ${fails} failed` : 'pipelines-cache: all passed')
process.exit(fails ? 1 : 0)
