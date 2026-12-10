// Notifications from the status bar poll: node tests/notify.mjs
// A fake GitLab; one repository open in Orca. The first poll only learns what is there. Then, with the
// default setting (involved): my MR's pipeline finishing (failed), my other MR merged and a review asked of
// me notify once; someone else's new MR does not. With "all" it does. A search that leaves MRs out for a
// while (as a rate-limited one does) does not make them notify again when they are back. With "off",
// nothing notifies. No request is made for notifications beyond the poll.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const W = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'gitx-notify-'))
process.env.GIT_CONFIG_GLOBAL = path.join(W, 'global.gitconfig')
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = T\n\temail = t@e\n[credential]\n\thelper = "!f() { echo username=u; echo password=TESTTOKEN; }; f"\n[init]\n\tdefaultBranch = main\n')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GITX_NO_BROWSER = '1'
process.env.GITX_CACHE = 'off'
process.env.GIT_CONTROL_ORCA_BIN = path.join(ROOT, 'fake-orca.mjs') // never the person's real Orca (paired servers)
process.env.GITX_API_KIND = 'gitlab'
process.env.GITX_REVIEWS_POLL = '700'
delete process.env.GIT_CONTROL_GH_BIN
delete process.env.GIT_CONTROL_GLAB_BIN
process.env.PATH = process.env.PATH.split(path.delimiter).filter((d) => !['gh.exe', 'glab.exe', 'gh', 'glab'].some((b) => fs.existsSync(path.join(d, b)))).join(path.delimiter)

const mr = (iid, author, extra = {}) => ({ iid, project_id: 5, title: `MR ${iid}`, author: { username: author }, state: 'opened', web_url: `http://x/group/proj/-/merge_requests/${iid}`, references: { full: `group/proj!${iid}` }, source_branch: 's' + iid, target_branch: 'main', updated_at: new Date().toISOString(), reviewers: [], assignees: [], head_pipeline: { status: 'running' }, ...extra })
const db = { 1: mr(1, 'me'), 2: mr(2, 'me', { head_pipeline: { status: 'success' } }) }
let requests = 0
let onRequest = null
const hidden = new Set() // left out of every list, as when a search fails for a while
let notify // Settings › notifyPullRequests (undefined: the default)
const server = http.createServer((rq, rs) => {
  requests++
  if (onRequest) {
    const fn = onRequest
    onRequest = null
    fn()
  }
  const send = (code, obj, headers = {}) => (rs.writeHead(code, { 'Content-Type': 'application/json', ...headers }), rs.end(JSON.stringify(obj)))
  const u = new URL(rq.url, 'http://x')
  const p = u.pathname.replace(/^\/api\/v4/, '')
  if (p === '/user') return send(200, { username: 'me' })
  const list = (state) => Object.values(db).filter((m) => m.state === state)
  if (/\/merge_requests$/.test(p)) {
    const state = u.searchParams.get('state') || 'opened'
    let l = list(state)
    if (u.searchParams.get('author_username')) l = l.filter((m) => m.author.username === u.searchParams.get('author_username'))
    else if (u.searchParams.get('reviewer_username')) l = l.filter((m) => m.reviewers.some((r) => r.username === u.searchParams.get('reviewer_username')))
    else if (u.searchParams.get('assignee_username')) l = []
    l = l.filter((m) => !hidden.has(m.iid))
    return send(200, l, { 'x-total': String(l.length) })
  }
  let m = p.match(/^\/projects\/\d+\/merge_requests\/(\d+)$/)
  if (m && db[m[1]]) return send(200, { ...db[m[1]], merged_at: db[m[1]].merged_at || null })
  if (/\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
  if (/^\/projects\/\d+$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
  if (/protected_branches/.test(p)) return send(200, [])
  send(404, { message: 'no route ' + p })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
process.env.GITX_API_BASE = `http://127.0.0.1:${port}/api/v4`

const repo = path.join(W, 'proj')
execFileSync('git', ['init', '-q', repo])
execFileSync('git', ['remote', 'add', 'origin', `http://127.0.0.1:${port}/group/proj.git`], { cwd: repo })

let wsAsks = 0
const notes = []
const bar = []
const orca = {
  panels: { handle() {}, post() {} },
  host: {
    has: (n) => ['statusBar.update', 'notifications.show', 'workspace.list'].includes(n),
    call: async (n, a) => {
      // like Orca: a status bar tooltip over 256 characters is refused
      if (n === 'statusBar.update' && a.tooltip && a.tooltip.length > 256) throw new Error('tooltip: Too big: expected string to have <=256 characters')
      if (n === 'notifications.show') notes.push(a)
      if (n === 'statusBar.update' && a.id === 'reviews') bar.push(a.text)
      // right after the plugin starts Orca may not answer yet: the first ask fails, which must not be kept
      if (n === 'workspace.list' && wsAsks++ === 0) throw new Error('plugin is not enabled with current consent')
      if (n === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }] }
      if (n === 'workspace.readContext') throw new Error('none')
      if (n === 'settings.get') return { settings: notify === undefined ? {} : { notifyPullRequests: notify } }
      return {}
    }
  },
  commands: { register() {} },
  events: { on() {} },
  log() {}
}
const mod = await import(pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href)
mod.default(orca)
let fails = 0
const ok = (c, n, x = '') => (c || fails++, console.log(`${c ? 'PASS' : 'FAIL'} notify ${n}${!c && x ? ' :: ' + x : ''}`))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  await mod._test.ready
  for (let i = 0; i < 4 && bar.length === 0; i++) await mod._test.tick() // the first polls learn what is there
  ok(notes.length === 0, 'nothing on the first poll', JSON.stringify(notes))
  ok(bar.at(-1) === 'MR/PR 2', 'the status bar counts every open one (mine too), not only those for me', JSON.stringify(bar))
  db[3] = mr(3, 'ann', { head_pipeline: { status: 'success' } }) // new, by someone else, in a repo open in Orca
  db[4] = mr(4, 'bob', { reviewers: [{ username: 'me' }] }) // new, asked of me
  db[1].head_pipeline = { status: 'failed' } // my MR's pipeline finished
  db[2].state = 'merged' // my other MR merged
  db[2].merged_at = new Date().toISOString()
  await mod._test.tick()
  let titles = notes.map((n) => n.title)
  ok(!titles.some((t) => /^New merge request/.test(t)), "by default, someone else's new MR is not notified", JSON.stringify(notes))
  ok(notes.some((n) => n.title === 'Review requested' && /!4/.test(n.body)), 'a review asked of me', JSON.stringify(notes))
  ok(titles.includes('Pipeline failed') && notes.some((n) => n.title === 'Pipeline failed' && /!1/.test(n.body)), "my MR's pipeline failed", JSON.stringify(notes))
  ok(titles.includes('Merged') && notes.some((n) => n.title === 'Merged' && /!2/.test(n.body)), 'my MR merged', JSON.stringify(notes))
  let n1 = notes.length
  await mod._test.tick()
  ok(notes.length === n1, 'nothing twice', JSON.stringify(notes.slice(n1)))

  notify = 'all'
  await mod._test.tick()
  db[5] = mr(5, 'cat', { head_pipeline: { status: 'success' } })
  await mod._test.tick()
  ok(notes.slice(n1).some((n) => /^New merge request/.test(n.title) && /!5/.test(n.body)), 'with "all", a new MR in a repo open in Orca', JSON.stringify(notes.slice(n1)))
  ok(!notes.slice(n1).some((n) => /!3/.test(n.body)), 'one already known when the setting changed is not new', JSON.stringify(notes.slice(n1)))

  // the searches leave them out for a few polls, then answer again: nothing is new
  hidden.add(3).add(4).add(5)
  await mod._test.tick()
  ok(bar.at(-1) === 'MR/PR 1', 'the left out ones are gone from this poll', JSON.stringify(bar.slice(-3)))
  n1 = notes.length
  hidden.clear()
  await mod._test.tick()
  ok(notes.length === n1, 'back after a partial poll: no notification again', JSON.stringify(notes.slice(n1)))

  notify = 'off'
  await mod._test.tick()
  n1 = notes.length
  db[6] = mr(6, 'dan', { reviewers: [{ username: 'me' }] })
  db[1].head_pipeline = { status: 'running' }
  await mod._test.tick()
  ok(notes.length === n1, 'with "off", nothing', JSON.stringify(notes.slice(n1)))

  // stop() stops polling, including when a poll is already in flight
  await new Promise((r) => {
    onRequest = r
  })
  await mod._test.stop()
  const reqAfterStop = requests
  await sleep(1500)
  ok(requests === reqAfterStop, 'after stop(), no further requests are sent', `moved by ${requests - reqAfterStop}`)
  server.close()

  // ==================== Part 2: Task 4.7 Notifications for changes while Orca was closed ====================
  const HOUR = 3600_000
  const DAY = 24 * HOUR
  const T0 = 1_700_000_000_000
  let p2Seq = 0

  function makeGitRepo(name, remoteUrl) {
    const dir = path.join(W, `p2-${name}-${++p2Seq}`)
    execFileSync('git', ['init', '-q', dir])
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir })
    execFileSync('git', ['config', 'gitcontrol.provider', 'gitlab'], { cwd: dir })
    return dir
  }

  function makeGlServer(getItems, { down = () => false, statusByProject = null, delayMs = 0 } = {}) {
    const log = []
    const srv = http.createServer((rq, rs) => {
      if (down()) {
        rq.destroy()
        return
      }
      const u = new URL(rq.url, 'http://127.0.0.1')
      const p = u.pathname.replace(/^\/api\/v4/, '')
      log.push({ method: rq.method, path: p, query: u.search })
      const finish = () => {
        const send = (code, obj, headers = {}) => {
          rs.writeHead(code, { 'Content-Type': 'application/json', ...headers })
          rs.end(JSON.stringify(obj))
        }
        if (p === '/user') return send(200, { username: 'me' })
        if (statusByProject && /^\/projects\/([^/]+)\/merge_requests$/.test(p)) {
          const proj = decodeURIComponent(p.match(/^\/projects\/([^/]+)\/merge_requests$/)[1])
          const stCode = statusByProject(proj)
          if (stCode) return send(stCode, { message: `HTTP ${stCode}` })
        }
        const items = getItems()
        if (/\/merge_requests$/.test(p)) {
          const st = u.searchParams.get('state') || 'opened'
          let l = items.filter((m) => m.state === st)
          if (u.searchParams.get('author_username')) l = l.filter((m) => m.author.username === u.searchParams.get('author_username'))
          else if (u.searchParams.get('reviewer_username')) l = l.filter((m) => (m.reviewers || []).some((r) => r.username === u.searchParams.get('reviewer_username')))
          else if (u.searchParams.get('assignee_username')) l = []
          return send(200, l, { 'x-total': String(l.length) })
        }
        const m = p.match(/^\/projects\/\d+\/merge_requests\/(\d+)$/)
        if (m) {
          const found = items.find((x) => x.iid === +m[1])
          return send(200, found || { iid: +m[1], project_id: 5, head_pipeline: { status: 'success' } })
        }
        if (/\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
        if (/^\/projects\/\d+$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
        if (/protected_branches/.test(p)) return send(200, [])
        send(200, [])
      }
      if (delayMs > 0) setTimeout(finish, delayMs)
      else finish()
    })
    return new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        const p = srv.address().port
        resolve({
          port: p,
          host: `127.0.0.1:${p}`,
          log,
          resetLog: () => {
            log.length = 0
          },
          close: () =>
            new Promise((r) => {
              srv.closeAllConnections?.()
              srv.close(r)
            })
        })
      })
    })
  }

  async function startP2Worker({ cacheDir, storage, hasStorage = true, clock, workspaces, setting = 'involved', apiBase = null, interval = null, onStorageSet = null, onSettingsGet = null, onStatusBarUpdate = null, env = {} }) {
    const prev = {
      GITX_CACHE: process.env.GITX_CACHE,
      GITX_CACHE_DIR: process.env.GITX_CACHE_DIR,
      GITX_API_BASE: process.env.GITX_API_BASE,
      GITX_API_KIND: process.env.GITX_API_KIND,
      GITX_REVIEWS_POLL: process.env.GITX_REVIEWS_POLL,
      GITX_INBOX_INTERVAL: process.env.GITX_INBOX_INTERVAL
    }
    for (const k of Object.keys(env)) prev[k] = process.env[k]
    delete process.env.GITX_CACHE
    process.env.GITX_CACHE_DIR = cacheDir
    if (apiBase) {
      process.env.GITX_API_BASE = apiBase
      process.env.GITX_API_KIND = 'gitlab'
    } else {
      delete process.env.GITX_API_BASE
      delete process.env.GITX_API_KIND
    }
    delete process.env.GITX_REVIEWS_POLL
    if (interval == null) delete process.env.GITX_INBOX_INTERVAL
    else process.env.GITX_INBOX_INTERVAL = String(interval)
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = String(v)
    }

    const shown = []
    const logs = []
    const barUpdates = []
    const handlers = {}
    const commands = {}
    const orcaP2 = {
      panels: { handle(n, fn) { handlers[n] = fn }, post() {} },
      host: {
        has: (n) => {
          if (n === 'storage.get' || n === 'storage.set') return hasStorage
          return ['statusBar.update', 'notifications.show', 'workspace.list'].includes(n)
        },
        call: async (n, a) => {
          if (n === 'storage.get') return { value: storage?.has(a.key) ? structuredClone(storage.get(a.key)) : undefined }
          if (n === 'storage.set') {
            if (onStorageSet) await onStorageSet(a.key, a.value)
            storage?.set(a.key, structuredClone(a.value))
            return {}
          }
          if (n === 'statusBar.update') {
            if (onStatusBarUpdate) await onStatusBarUpdate(a)
            barUpdates.push(a)
            return {}
          }
          if (n === 'notifications.show') {
            shown.push(a)
            return {}
          }
          if (n === 'workspace.list') return { workspaces }
          if (n === 'settings.get') {
            if (onSettingsGet) await onSettingsGet()
            return { settings: { notifyPullRequests: setting } }
          }
          return {}
        }
      },
      commands: { register(n, fn) { commands[n] = fn } },
      events: { on() {} },
      log(m) {
        logs.push(String(m))
      }
    }
    const url = pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href + `?p2=${++p2Seq}`
    const m = await import(url)
    m._test.setNow(clock)
    m.default(orcaP2)
    await m._test.ready
    return {
      mod: m,
      shown,
      logs,
      barUpdates,
      handlers,
      commands,
      stop: async () => {
        await m._test.stop()
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      }
    }
  }

  function makeMr(host, iid, extra = {}) {
    return {
      iid,
      project_id: 5,
      title: `MR ${iid}`,
      author: { username: 'me' },
      state: 'opened',
      web_url: `http://${host}/group/proj/-/merge_requests/${iid}`,
      references: { full: `group/proj!${iid}` },
      source_branch: `s${iid}`,
      target_branch: 'main',
      sha: `sha${iid}`,
      updated_at: new Date(T0).toISOString(),
      reviewers: [],
      assignees: [],
      head_pipeline: { status: 'success' },
      ...extra
    }
  }

  // (a) merged overnight + (b) first run + (h) not twice
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    items = [makeMr(srv.host, 1)]
    const rdir = makeGitRepo('47a', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-47a')
    const storage = new Map()

    // (b) first run: empty storage -> no notification
    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    ok(w1.shown.length === 0, '4.7b first run: empty storage shows nothing', JSON.stringify(w1.shown))
    await w1.stop()

    // (a) merged overnight: merged 8 hours ago; restart at T0 + 10h -> 1 "Merged" notification
    t = T0 + 10 * HOUR
    items = [makeMr(srv.host, 1, { state: 'merged', merged_at: new Date(t - 8 * HOUR).toISOString(), updated_at: new Date(t - 8 * HOUR).toISOString() })]
    const w2 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w2.mod._test.tick()
    ok(w2.shown.length === 1 && w2.shown[0].title === 'Merged', '4.7a merged overnight: exactly one Merged notification', JSON.stringify(w2.shown))
    await w2.stop()

    // (h) not twice: second restart with no further change -> 0 notifications
    t += 10 * 60_000
    const w3 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w3.mod._test.tick()
    ok(w3.shown.length === 0, '4.7h not twice: second restart shows none', JSON.stringify(w3.shown))
    await w3.stop()
    await srv.close()
  }

  // (c) old change: merged 3 days ago -> none
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    items = [makeMr(srv.host, 1)]
    const rdir = makeGitRepo('47c', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-47c')
    const storage = new Map()

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    await w1.stop()

    t = T0 + 4 * DAY
    items = [makeMr(srv.host, 1, { state: 'merged', merged_at: new Date(t - 3 * DAY).toISOString(), updated_at: new Date(t - 3 * DAY).toISOString() })]
    const w2 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w2.mod._test.tick()
    ok(w2.shown.length === 0, '4.7c old change: merged 3 days ago shows none', JSON.stringify(w2.shown))
    await w2.stop()
    await srv.close()
  }

  // (d) pipeline passed while closed: 2h ago without finish time -> 1 notification; 3 days ago without finish time -> none
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    items = [makeMr(srv.host, 1, { head_pipeline: { status: 'running' } })]
    const rdir = makeGitRepo('47d', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-47d-1')
    const storage = new Map()

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    await w1.stop()

    // Save a copy of storage for the 3-day test
    const storage3d = new Map([...storage.entries()].map(([k, v]) => [k, structuredClone(v)]))

    // 2 hours later, pipeline passed, NO finished_at
    t = T0 + 2 * HOUR
    items = [makeMr(srv.host, 1, { head_pipeline: { status: 'success' } })]
    const w2 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w2.mod._test.tick()
    ok(w2.shown.length === 1 && w2.shown[0].title === 'Pipeline passed', '4.7d pipeline passed 2h ago without finish time notifies', JSON.stringify(w2.shown))
    await w2.stop()

    // 3 days later, pipeline passed, NO finished_at -> none
    t = T0 + 3 * DAY
    const cacheDir3d = path.join(W, 'cache-47d-2')
    const w3 = await startP2Worker({ cacheDir: cacheDir3d, storage: storage3d, clock: () => t, workspaces })
    await w3.mod._test.tick()
    ok(w3.shown.length === 0, '4.7d pipeline passed after 3d stop without finish time shows none', JSON.stringify(w3.shown))
    await w3.stop()
    await srv.close()
  }

  // (e) no longer listed: absent from first answer -> none shown, no request for its own path
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    items = [makeMr(srv.host, 42)]
    const rdir = makeGitRepo('47e', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-47e')
    const storage = new Map()

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    await w1.stop()

    t = T0 + 2 * HOUR
    items = []
    srv.resetLog()
    const w2 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w2.mod._test.tick()
    const ownPathReqs = srv.log.filter((x) => /\/merge_requests\/42(\/|$)/.test(x.path))
    ok(w2.shown.length === 0 && ownPathReqs.length === 0, '4.7e no longer listed: none shown and no own-path request', JSON.stringify({ shown: w2.shown, ownPathReqs }))
    await w2.stop()
    await srv.close()
  }

  // (f) turned off: setting is off -> none shown, stored state still updated
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    items = [makeMr(srv.host, 1)]
    const rdir = makeGitRepo('47f', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-47f')
    const storage = new Map()

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces, setting: 'off' })
    await w1.mod._test.tick()
    await w1.stop()

    t = T0 + 2 * HOUR
    items = [makeMr(srv.host, 1, { state: 'merged', merged_at: new Date(t - HOUR).toISOString(), updated_at: new Date(t - HOUR).toISOString() })]
    const w2 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces, setting: 'off' })
    await w2.mod._test.tick()
    const saved = storage.get('notify.state')
    const entry = saved?.items?.[`http://${srv.host}/group/proj/-/merge_requests/1`]
    ok(w2.shown.length === 0 && entry?.state === 'merged', '4.7f turned off: none shown and stored state updated', JSON.stringify({ shown: w2.shown, entry }))
    await w2.stop()
    await srv.close()
  }

  // (g) at most five: 8 merged within last day -> exactly 5 shown
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    items = Array.from({ length: 8 }, (_, i) => makeMr(srv.host, i + 1))
    const rdir = makeGitRepo('47g', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-47g')
    const storage = new Map()

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    await w1.stop()

    t = T0 + 4 * HOUR
    items = Array.from({ length: 8 }, (_, i) => makeMr(srv.host, i + 1, { state: 'merged', merged_at: new Date(t - 2 * HOUR).toISOString(), updated_at: new Date(t - 2 * HOUR).toISOString() }))
    const w2 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w2.mod._test.tick()
    ok(w2.shown.length === 5 && w2.shown.every((n) => n.title === 'Merged'), '4.7g at most five: exactly 5 shown for 8 merged', JSON.stringify(w2.shown.length))
    await w2.stop()
    await srv.close()
  }

  // (i) not from the cached answer: cache differs from stored notify.state before offline restart -> 0 notifications, stored state unchanged
  {
    let t = T0
    let items = []
    let isDown = false
    const srv = await makeGlServer(() => items, { down: () => isDown })
    items = [makeMr(srv.host, 1)]
    const rdir = makeGitRepo('47i', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-47i')
    const storage = new Map()

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    const savedBeforeCacheChange = structuredClone(storage.get('notify.state'))

    // Update the SQLite cache to hold MR 1 merged + MR 2 review-requested WITHOUT updating notify.state
    t = T0 + 10 * 60_000
    items = [
      makeMr(srv.host, 1, { state: 'merged', merged_at: new Date(t - 60_000).toISOString(), updated_at: new Date(t - 60_000).toISOString() }),
      makeMr(srv.host, 2, { author: { username: 'ann' }, reviewers: [{ username: 'me' }], updated_at: new Date(t - 60_000).toISOString() })
    ]
    await w1.handlers['reviews.list']({ repo: rdir, fresh: true })
    await w1.stop()
    // Ensure stored notify.state still reflects the earlier open-only MR 1 while cache has the newer merged + review-requested state
    storage.set('notify.state', savedBeforeCacheChange)
    const beforeState = JSON.stringify(storage.get('notify.state'))

    t = T0 + 2 * HOUR
    isDown = true
    const w2 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w2.mod._test.tick()
    const afterState = JSON.stringify(storage.get('notify.state'))
    ok(w2.shown.length === 0 && beforeState && beforeState === afterState, '4.7i not from cached answer: none shown and stored state unchanged', JSON.stringify({ shown: w2.shown, beforeLen: beforeState?.length, afterLen: afterState?.length }))
    await w2.stop()
    await srv.close()
  }

  // (j) size: 400 tracked MRs -> <= 300 entries and under 200 KiB
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    // Seed 380 prior entries with older seen timestamps plus 40 live items = 420 tracked MRs (with long URLs to exercise byte cap too)
    const rdir = makeGitRepo('47j', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-47j')
    const storage = new Map()
    const seedItems = {}
    for (let i = 1; i <= 380; i++) {
      seedItems[`http://${srv.host}/group/proj/-/merge_requests/${1000 + i}`] = { state: 'open', ci: 'passed', mine: true, asked: false, seen: T0 - (400 - i) * 1000 }
    }
    storage.set('notify.state', { at: T0 - 1000, items: seedItems })
    items = Array.from({ length: 40 }, (_, i) => makeMr(srv.host, i + 1))

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    const saved = storage.get('notify.state')
    const count = saved?.items ? Object.keys(saved.items).length : -1
    const bytes = saved ? Buffer.byteLength(JSON.stringify(saved), 'utf8') : -1
    ok(count > 0 && count <= 300 && bytes > 0 && bytes < 200 * 1024, '4.7j size: 400 tracked MRs capped <=300 and <200 KiB', JSON.stringify({ count, bytes }))
    await w1.stop()
    await srv.close()
  }

  // (k) storage absent: nothing throws, no error logged, in-session notifications still work
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    items = [makeMr(srv.host, 1)]
    const rdir = makeGitRepo('47k', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-47k')
    const unhandled = []
    const onRej = (e) => unhandled.push(String(e?.message || e))
    process.on('unhandledRejection', onRej)

    const w1 = await startP2Worker({ cacheDir, storage: null, hasStorage: false, clock: () => t, workspaces })
    try {
      await w1.mod._test.tick()
      const afterFirst = [...w1.shown]
      t += 4 * 60_000
      items = [makeMr(srv.host, 1, { state: 'merged', merged_at: new Date(t - 60_000).toISOString(), updated_at: new Date(t - 60_000).toISOString() })]
      await w1.mod._test.tick()
      const pollErrLogs = w1.logs.filter((l) => /reviews poll:|error|throw/i.test(l))
      ok(
        afterFirst.length === 0 && w1.shown.length === 1 && w1.shown[0].title === 'Merged' && pollErrLogs.length === 0 && unhandled.length === 0,
        '4.7k storage absent: nothing throws',
        JSON.stringify({ afterFirst, shown: w1.shown, logs: w1.logs, unhandled })
      )
    } finally {
      process.off('unhandledRejection', onRej)
      await w1.stop()
      await srv.close()
    }
  }

  // (l) one host down: two hosts; H2 refuses connections after restart -> H1 notified once; when H2 returns later, H2 notified then
  {
    let t = T0
    let items1 = []
    let items2 = []
    let h2Down = false
    const srv1 = await makeGlServer(() => items1)
    const srv2 = await makeGlServer(() => items2, { down: () => h2Down })
    items1 = [makeMr(srv1.host, 1)]
    items2 = [makeMr(srv2.host, 2)]
    const r1 = makeGitRepo('47l-1', `http://${srv1.host}/group/proj.git`)
    const r2 = makeGitRepo('47l-2', `http://${srv2.host}/group/proj.git`)
    const workspaces = [
      { id: 'w1', kind: 'folder', name: 'p1', path: r1, hostId: 'local' },
      { id: 'w2', kind: 'folder', name: 'p2', path: r2, hostId: 'local' }
    ]
    const cacheDir = path.join(W, 'cache-47l')
    const storage = new Map()

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    await w1.stop()

    // Restart 4 hours later: both merged 2 hours ago, but H2 is down
    t = T0 + 4 * HOUR
    items1 = [makeMr(srv1.host, 1, { state: 'merged', merged_at: new Date(t - 2 * HOUR).toISOString(), updated_at: new Date(t - 2 * HOUR).toISOString() })]
    items2 = [makeMr(srv2.host, 2, { state: 'merged', merged_at: new Date(t - 2 * HOUR).toISOString(), updated_at: new Date(t - 2 * HOUR).toISOString() })]
    h2Down = true

    const w2 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w2.mod._test.tick()
    const afterFirst = [...w2.shown]
    ok(afterFirst.length === 1 && afterFirst[0].title === 'Merged' && /!1/.test(afterFirst[0].body), '4.7l one host down: healthy host notified once', JSON.stringify(afterFirst))

    // H2 comes back online on the next interval -> H2 notified once, H1 not notified again
    h2Down = false
    t += 4 * 60_000
    await w2.mod._test.tick()
    const afterSecond = w2.shown.slice(afterFirst.length)
    ok(afterSecond.length === 1 && afterSecond[0].title === 'Merged' && /!2/.test(afterSecond[0].body), '4.7l one host down: recovered host notified when it answers', JSON.stringify(afterSecond))
    await w2.stop()
    await srv1.close()
    await srv2.close()
  }

  // ==================== Phase 4 Review Fix Round 1 (Part B: B1 to B6) ====================

  // B1: failing storage.set for notify.state causes no unhandled rejection and retries on next poll
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    items = [makeMr(srv.host, 1)]
    const rdir = makeGitRepo('b1', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-b1')
    const storage = new Map()
    let failNotifyWrite = true
    const unhandled = []
    const onRej = (e) => unhandled.push(String(e?.message || e))
    process.on('unhandledRejection', onRej)

    const w1 = await startP2Worker({
      cacheDir,
      storage,
      clock: () => t,
      workspaces,
      onStorageSet: (key) => {
        if (key === 'notify.state' && failNotifyWrite) throw new Error('storage down')
      }
    })
    try {
      await w1.mod._test.tick()
      await new Promise((r) => setImmediate(r))
      const savedAfterFail = storage.get('notify.state')
      failNotifyWrite = false
      t += 4 * 60_000
      await w1.mod._test.tick()
      await new Promise((r) => setImmediate(r))
      const savedAfterRetry = storage.get('notify.state')
      ok(
        unhandled.length === 0 && !savedAfterFail && Boolean(savedAfterRetry?.items?.[`http://${srv.host}/group/proj/-/merge_requests/1`]),
        'B1 failing storage.set for notify.state causes no unhandled rejection and retries on next poll',
        JSON.stringify({ unhandled, savedAfterFail: !!savedAfterFail, savedAfterRetry: !!savedAfterRetry })
      )
    } finally {
      process.off('unhandledRejection', onRej)
      await w1.stop()
      await srv.close()
    }
  }

  // B2: a denied (403) or cold-failed (404) list does not silence the host's notifications or startup status bar
  {
    let t = T0
    let items = []
    let isDown = false
    const srv = await makeGlServer(() => items, {
      down: () => isDown,
      statusByProject: (proj) => (proj === 'group/secret' ? 403 : proj === 'group/missing' ? 404 : 0)
    })
    items = [makeMr(srv.host, 1)]
    const rMain = makeGitRepo('b2-main', `http://${srv.host}/group/proj.git`)
    const rSecret = makeGitRepo('b2-secret', `http://${srv.host}/group/secret.git`)
    const rMissing = makeGitRepo('b2-missing', `http://${srv.host}/group/missing.git`)
    const workspaces = [
      { id: 'w1', kind: 'folder', name: 'proj', path: rMain, hostId: 'local' },
      { id: 'w2', kind: 'folder', name: 'secret', path: rSecret, hostId: 'local' },
      { id: 'w3', kind: 'folder', name: 'missing', path: rMissing, hostId: 'local' }
    ]
    const cacheDir = path.join(W, 'cache-b2')
    const storage = new Map()

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    // New review request on the same host while group/secret returns 403 and group/missing returns 404
    items = [
      makeMr(srv.host, 1),
      makeMr(srv.host, 2, { author: { username: 'ann' }, reviewers: [{ username: 'me' }], updated_at: new Date(t + 60_000).toISOString() })
    ]
    for (let k = 0; k < 3; k++) {
      t += 4 * 60_000
      await w1.mod._test.tick()
    }
    const notified = [...w1.shown]
    await w1.stop()

    // Restart while offline with no fastPoll (initial poll waits 15s): wait for startup _composeOnly statusBar.update event
    isDown = true
    let resolveBar
    const barPainted = new Promise((res) => {
      resolveBar = res
    })
    const w2 = await startP2Worker({
      cacheDir,
      storage,
      clock: () => t,
      workspaces,
      interval: null,
      onStatusBarUpdate: (a) => {
        if (a.id === 'reviews' && a.text.includes('MR/PR 2')) resolveBar(a)
      }
    })
    const existingBar = w2.barUpdates.find((b) => b.id === 'reviews' && b.text.includes('MR/PR 2'))
    const barAtStart = existingBar || (await Promise.race([barPainted, new Promise((r) => setTimeout(() => r(null), 5000))]))
    ok(
      notified.length === 1 && notified[0].title === 'Review requested' && /!2/.test(notified[0].body) && Boolean(barAtStart?.text?.includes('MR/PR 2')),
      'B2 denied or cold-failed list does not silence host notifications or startup status bar',
      JSON.stringify({ notified, barAtStart })
    )
    await w2.stop()
    await srv.close()
  }

  // B3: cap over 300 keeps notifying entries (asked, mine) and newest items across restarts
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    // 320 open MRs: #1..#3 are newest review requests (asked), #4..#320 are older non-notifying repo MRs
    items = Array.from({ length: 320 }, (_, idx) => {
      const n = idx + 1
      return makeMr(srv.host, n, {
        author: { username: 'ann' },
        reviewers: n <= 3 ? [{ username: 'me' }] : [],
        updated_at: new Date(T0 - idx * 1000).toISOString()
      })
    })
    const rdir = makeGitRepo('b3', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-b3')
    const storage = new Map()

    const w1 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w1.mod._test.tick()
    await w1.stop()

    const saved = storage.get('notify.state')
    const keptTop3 = [1, 2, 3].every((n) => Boolean(saved?.items?.[`http://${srv.host}/group/proj/-/merge_requests/${n}`]))

    // Restart 1 and Restart 2 with the same 320 MRs -> 0 duplicate "Review requested" notifications
    t += 5 * 60_000
    const w2 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w2.mod._test.tick()
    const shown2 = [...w2.shown]
    await w2.stop()

    t += 5 * 60_000
    const w3 = await startP2Worker({ cacheDir, storage, clock: () => t, workspaces })
    await w3.mod._test.tick()
    const shown3 = [...w3.shown]
    await w3.stop()

    ok(
      keptTop3 && Object.keys(saved?.items || {}).length === 300 && shown2.length === 0 && shown3.length === 0,
      'B3 cap over 300 keeps notifying and newest items across restarts',
      JSON.stringify({ keptTop3, savedCount: Object.keys(saved?.items || {}).length, shown2, shown3 })
    )
    await srv.close()
  }

  // B4: per-host observation time rewrites hourly while unchanged and scopes 24h rule per host
  {
    // Part 1: open 30h with unchanged inbox, closed 1h -> new review request notifies
    let t = T0
    let itemsA = []
    const srvA = await makeGlServer(() => itemsA)
    itemsA = [makeMr(srvA.host, 1, { author: { username: 'ann' } })]
    const rA = makeGitRepo('b4-p1', `http://${srvA.host}/group/proj.git`)
    const workspacesA = [{ id: 'wa', kind: 'folder', name: 'proj', path: rA, hostId: 'local' }]
    const cacheDirA = path.join(W, 'cache-b4-p1')
    const storageA = new Map()

    const w1 = await startP2Worker({ cacheDir: cacheDirA, storage: storageA, clock: () => t, workspaces: workspacesA })
    await w1.mod._test.tick()
    for (let h = 1; h <= 30; h++) {
      t = T0 + h * HOUR
      await w1.mod._test.tick()
    }
    await w1.stop()

    t = T0 + 31 * HOUR
    itemsA = [
      makeMr(srvA.host, 1, { author: { username: 'ann' } }),
      makeMr(srvA.host, 2, { author: { username: 'ann' }, reviewers: [{ username: 'me' }], updated_at: new Date(t - 10 * 60_000).toISOString() })
    ]
    const w2 = await startP2Worker({ cacheDir: cacheDirA, storage: storageA, clock: () => t, workspaces: workspacesA })
    await w2.mod._test.tick()
    const p1Shown = [...w2.shown]
    await w2.stop()
    await srvA.close()

    // Part 2: two hosts; Host 2 down > 24h while Host 1 changes at T0+26h; restart at T0+27h -> Host 1 notifies, Host 2 does not
    let t2 = T0
    let items1 = []
    let items2 = []
    let h2Down = false
    const srv1 = await makeGlServer(() => items1)
    const srv2 = await makeGlServer(() => items2, { down: () => h2Down })
    items1 = [makeMr(srv1.host, 1)]
    items2 = [makeMr(srv2.host, 2, { head_pipeline: { status: 'running' } })]
    const r1 = makeGitRepo('b4-p2-1', `http://${srv1.host}/group/proj.git`)
    const r2 = makeGitRepo('b4-p2-2', `http://${srv2.host}/group/proj.git`)
    const ws2 = [
      { id: 'w1', kind: 'folder', name: 'p1', path: r1, hostId: 'local' },
      { id: 'w2', kind: 'folder', name: 'p2', path: r2, hostId: 'local' }
    ]
    const cacheDir2 = path.join(W, 'cache-b4-p2')
    const storage2 = new Map()

    const wa = await startP2Worker({ cacheDir: cacheDir2, storage: storage2, clock: () => t2, workspaces: ws2 })
    await wa.mod._test.tick()
    // Host 2 goes down; Host 1 updates at T0 + 26h, triggering a notify.state write
    h2Down = true
    t2 = T0 + 26 * HOUR
    items1 = [makeMr(srv1.host, 1), makeMr(srv1.host, 10, { author: { username: 'ann' }, reviewers: [{ username: 'me' }], updated_at: new Date(t2).toISOString() })]
    await wa.mod._test.tick()
    await wa.stop()

    // Restart at T0 + 27h: Host 2 comes back with un-timestamped pipeline pass + new review request; Host 1 gets new review request
    h2Down = false
    t2 = T0 + 27 * HOUR
    items1 = [
      makeMr(srv1.host, 1),
      makeMr(srv1.host, 10, { author: { username: 'ann' }, reviewers: [{ username: 'me' }], updated_at: new Date(T0 + 26 * HOUR).toISOString() }),
      makeMr(srv1.host, 11, { author: { username: 'ann' }, reviewers: [{ username: 'me' }], updated_at: new Date(t2 - 10 * 60_000).toISOString() })
    ]
    items2 = [
      makeMr(srv2.host, 2, { head_pipeline: { status: 'success' } }),
      makeMr(srv2.host, 20, { author: { username: 'ann' }, reviewers: [{ username: 'me' }], updated_at: new Date(t2 - 10 * 60_000).toISOString() })
    ]
    const wb = await startP2Worker({ cacheDir: cacheDir2, storage: storage2, clock: () => t2, workspaces: ws2 })
    await wb.mod._test.tick()
    const p2Shown = [...wb.shown]
    await wb.stop()
    await srv1.close()
    await srv2.close()

    ok(
      p1Shown.length === 1 &&
        p1Shown[0].title === 'Review requested' &&
        /!2/.test(p1Shown[0].body) &&
        p2Shown.length === 1 &&
        /!11/.test(p2Shown[0].body),
      'B4 per-host observation time rewrites hourly and scopes 24h rule per host',
      JSON.stringify({ p1Shown, p2Shown })
    )
  }

  // B5: overlapping checkReviews and timer poll notify the same change once
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items, { delayMs: 20 })
    items = []
    const rdir = makeGitRepo('b5', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-b5')
    const storage = new Map()
    let barrierArmed = false
    let waitFirst = null

    const w1 = await startP2Worker({
      cacheDir,
      storage,
      clock: () => t,
      workspaces,
      onSettingsGet: async () => {
        if (!barrierArmed) return
        if (!waitFirst) {
          let release
          waitFirst = { release: () => release() }
          await new Promise((res) => {
            release = res
            setTimeout(res, 180)
          })
        } else {
          waitFirst.release()
        }
      }
    })
    await w1.mod._test.tick()
    items = [makeMr(srv.host, 99, { author: { username: 'ann' }, reviewers: [{ username: 'me' }], updated_at: new Date(t + 60_000).toISOString() })]
    t += 4 * 60_000
    srv.resetLog()
    barrierArmed = true
    await Promise.all([w1.mod._test.tick(), w1.commands.checkReviews()])
    const revCalls = srv.log.filter((x) => x.path.includes('/merge_requests') && x.query.includes('reviewer_username=')).length
    const shown99 = w1.shown.filter((n) => /!99/.test(n.body))
    ok(
      shown99.length === 1 && revCalls >= 2,
      'B5 overlapping checkReviews and timer poll notify once',
      JSON.stringify({ shown: w1.shown, revCalls })
    )
    await w1.stop()
    await srv.close()
  }

  // B6: CLI sign-in with null cache identity (GH_TOKEN set) still notifies while caching is on
  {
    let t = T0
    let prs = []
    const ghSrv = http.createServer((rq, rs) => {
      const u = new URL(rq.url, 'http://127.0.0.1')
      const send = (code, obj) => {
        rs.writeHead(code, { 'Content-Type': 'application/json' })
        rs.end(JSON.stringify(obj))
      }
      if (u.pathname === '/user') return send(200, { login: 'me' })
      if (u.pathname === '/search/issues') {
        const q = u.searchParams.get('q') || ''
        if (q.includes('--review-requested=@me')) return send(200, { items: prs.filter((p) => p.reviewRequested) })
        if (q.includes('--author=@me')) return send(200, { items: prs.filter((p) => p.user.login === 'me') })
        if (q.includes('--repo')) return send(200, { items: prs })
        return send(200, { items: [] })
      }
      if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(u.pathname)) {
        return send(200, { number: 1, head: { sha: 'sha1' }, statusCheckRollup: [] })
      }
      if (/\/reviews$/.test(u.pathname)) return send(200, [])
      if (/^\/repos\/[^/]+\/[^/]+$/.test(u.pathname)) return send(200, { permissions: { push: true } })
      send(200, [])
    })
    await new Promise((r) => ghSrv.listen(0, '127.0.0.1', r))
    const ghPort = ghSrv.address().port
    const ghRepo = path.join(W, `p2-b6-${++p2Seq}`)
    execFileSync('git', ['init', '-q', ghRepo])
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/o/r.git'], { cwd: ghRepo })
    const emptyGitConfig = path.join(W, 'b6-empty.gitconfig')
    fs.writeFileSync(emptyGitConfig, '[user]\n\tname = T\n\temail = t@e\n')
    prs = [
      {
        number: 1,
        title: 'Existing PR',
        html_url: 'https://github.com/o/r/pull/1',
        repository_url: 'https://api.github.com/repos/o/r',
        user: { login: 'me' },
        updated_at: new Date(T0).toISOString(),
        state: 'open',
        draft: false,
        labels: [],
        comments: 0,
        assignees: [],
        reviewRequested: false
      }
    ]
    const workspaces = [{ id: 'wb6', kind: 'folder', name: 'r', path: ghRepo, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-b6')
    const storage = new Map()
    const w1 = await startP2Worker({
      cacheDir,
      storage,
      clock: () => t,
      workspaces,
      env: {
        GIT_CONFIG_GLOBAL: emptyGitConfig,
        GIT_CONTROL_GH_BIN: path.join(ROOT, 'fake-forge-cli.mjs'),
        FAKE_FORGE_KIND: 'github',
        FAKE_FORGE_URL: `http://127.0.0.1:${ghPort}`,
        FAKE_FORGE_CLI_USER: 'me',
        GH_TOKEN: 'fake_gh_tok_b6'
      }
    })
    try {
      await w1.mod._test.tick()
      prs.push({
        number: 2,
        title: 'Please review',
        html_url: 'https://github.com/o/r/pull/2',
        repository_url: 'https://api.github.com/repos/o/r',
        user: { login: 'ann' },
        updated_at: new Date(T0 + 60_000).toISOString(),
        state: 'open',
        draft: false,
        labels: [],
        comments: 0,
        assignees: [],
        reviewRequested: true
      })
      t += 4 * 60_000
      await w1.mod._test.tick()
      ok(
        w1.shown.length === 1 && w1.shown[0].title === 'Review requested' && /#2/.test(w1.shown[0].body),
        'B6 cli sign-in with null cache identity still notifies',
        JSON.stringify(w1.shown)
      )
    } finally {
      await w1.stop()
      await new Promise((r) => {
        ghSrv.closeAllConnections?.()
        ghSrv.close(r)
      })
    }
  }

  // ==================== Phase 4 Review Fix Round 2 (C4) ====================

  // C4: delayed older poll does not overwrite newer notification state
  {
    let t = T0
    let items = []
    const srv = await makeGlServer(() => items)
    items = [makeMr(srv.host, 1, { head_pipeline: { status: 'running' } })]
    const rdir = makeGitRepo('c4', `http://${srv.host}/group/proj.git`)
    const workspaces = [{ id: 'w', kind: 'folder', name: 'proj', path: rdir, hostId: 'local' }]
    const cacheDir = path.join(W, 'cache-c4')
    const storage = new Map()
    let holdNextBar = false
    let barHit = null
    let releaseBar = null
    const barHitPromise = new Promise((res) => {
      barHit = res
    })

    let initRepaintDone
    const initRepaintPromise = new Promise((res) => {
      initRepaintDone = res
    })
    let initPaintedCount = 0
    const w1 = await startP2Worker({
      cacheDir,
      storage,
      clock: () => t,
      workspaces,
      interval: null,
      onStatusBarUpdate: async (a) => {
        if (a.id === 'reviews') {
          initPaintedCount++
          if (initPaintedCount >= 2) initRepaintDone()
        }
        if (holdNextBar && a.id === 'reviews') {
          holdNextBar = false
          barHit()
          await new Promise((res) => {
            releaseBar = res
          })
        }
      }
    })
    try {
      // Initial poll learns MR 1 running; wait for its 100ms inboxChanged repaint event before arming the Poll 1 barrier
      await w1.mod._test.tick()
      await Promise.race([initRepaintPromise, new Promise((r) => setTimeout(r, 500))])
      // Poll 1 starts with MR 1 still running, but pauses in statusBar.update (after fresh fetch, right before queueNotifyReviews)
      t += 4 * 60_000
      holdNextBar = true
      const p1 = w1.commands.checkReviews()
      await barHitPromise
      // While Poll 1 (older, MR 1 running) is paused in paintReviewsBar, MR 1 passes and Poll 2 runs and notifies once
      items = [makeMr(srv.host, 1, { head_pipeline: { status: 'success' }, updated_at: new Date(t + 60_000).toISOString() })]
      t += 60_000
      await w1.commands.checkReviews()
      const afterPoll2 = w1.shown.filter((n) => n.title === 'Pipeline passed').length
      // Now let Poll 1 finish painting and reach queueNotifyReviews with its stale running snapshot
      releaseBar()
      await p1
      // Poll 3 sees MR 1 still passed: must NOT notify Pipeline passed a second time
      t += 4 * 60_000
      await w1.mod._test.tick()
      const afterPoll3 = w1.shown.filter((n) => n.title === 'Pipeline passed').length
      ok(
        afterPoll2 === 1 && afterPoll3 === 1,
        'C4 delayed older poll does not overwrite newer notification state',
        JSON.stringify({ afterPoll2, afterPoll3, shown: w1.shown })
      )
    } finally {
      if (releaseBar) releaseBar()
      await w1.stop()
      await srv.close()
    }
  }
} catch (e) {
  fails++
  console.log('CRASH', e.stack)
}
console.log(`notify: ${fails ? fails + ' failed' : 'all passed'}`)
try { server.close() } catch {}
try {
  fs.rmSync(W, { recursive: true, force: true })
} catch {}
process.exit(fails ? 1 : 0)
