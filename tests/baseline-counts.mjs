// Request counts of inbox and pipelines loads against fake GitHub, GitLab and Bitbucket servers.
// Usage (from tests/):
//   node baseline-counts.mjs            prints 12 COUNT lines (GITX_CACHE=off)
//   node baseline-counts.mjs --after    same with GITX_CACHE_DIR plus inbox-after-restart
//   node baseline-counts.mjs --verbose  also prints per-path request breakdowns
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const THIS_FILE = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(THIS_FILE))
const args = process.argv.slice(2)

// ---------- Child mode: imports worker/main.mjs cleanly for one provider ----------
if (args[0] === '--child') {
  delete process.env.GIT_CONTROL_GH_BIN
  delete process.env.GIT_CONTROL_GLAB_BIN
  const [, mode, repo, storageFile] = args
  const readStore = () => {
    try { return JSON.parse(fs.readFileSync(storageFile, 'utf8')) } catch { return {} }
  }
  const writeStore = (obj) => fs.writeFileSync(storageFile, JSON.stringify(obj))

  const handlers = {}
  const orca = {
    panels: { handle: (n, f) => { handlers[n] = f }, post() {} },
    host: {
      has: (n) => n === 'storage.get' || n === 'storage.set',
      call: async (n, a) => {
        if (n === 'storage.get') return { value: readStore()[a.key] ?? null }
        if (n === 'storage.set') {
          const s = readStore()
          s[a.key] = a.value
          writeStore(s)
          return {}
        }
        return {}
      }
    },
    commands: { register() {} },
    events: { on() {} },
    log() {}
  }

  const mod = await import(pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href)
  mod.default(orca)

  const control = async (phase) => {
    await fetch(`${process.env.BASELINE_CTRL_BASE}/__phase?name=${encodeURIComponent(phase)}`)
  }

  if (mode === 'main') {
    await control('inbox-cold')
    const cold = await handlers['reviews.list']({ repo })
    if (!cold || !Array.isArray(cold.items) || cold.items.length < 12) {
      throw new Error(`inbox-cold expected >=12 items, got ${cold?.items?.length} errors=${JSON.stringify(cold?.errors)}`)
    }

    await control('inbox-quiet-cycle')
    const quiet = await handlers['reviews.list']({ repo, fresh: true })
    if (!quiet || !Array.isArray(quiet.items) || quiet.items.length < 12) {
      throw new Error(`inbox-quiet-cycle expected >=12 items, got ${quiet?.items?.length}`)
    }

    await control('pipelines-cold')
    const pCold = await handlers.git({ op: 'pipelines', repo, args: { all: true } })
    if (!pCold || !Array.isArray(pCold.items) || pCold.items.length < 50) {
      throw new Error(`pipelines-cold expected 50 items, got ${pCold?.items?.length}`)
    }

    await control('pipelines-refresh')
    const pRef = await handlers.git({ op: 'pipelines', repo, args: { all: true, fresh: true } })
    if (!pRef || !Array.isArray(pRef.items) || pRef.items.length < 50) {
      throw new Error(`pipelines-refresh expected 50 items, got ${pRef?.items?.length}`)
    }
    await control('done')
  } else if (mode === 'restart') {
    const res = await handlers['reviews.list']({ repo })
    if (process.send) await new Promise((r) => process.send('reviews-answered', r))
    if (!res || !Array.isArray(res.items) || res.items.length < 12) {
      throw new Error(`inbox-after-restart expected >=12 items, got ${res?.items?.length}`)
    }
  }
  process.exit(0)
}

// ---------- Parent mode: fake servers, isolation, counts ----------
const AFTER = args.includes('--after')
const VERBOSE = args.includes('--verbose')
const PROVIDERS = ['github', 'gitlab', 'bitbucket']
const FIXED_TIME = '2026-12-01T10:00:00Z'

const CLEAN_PATH = process.env.PATH
  .split(path.delimiter)
  .filter((d) => !['gh.exe', 'glab.exe', 'gh', 'glab'].some((b) => fs.existsSync(path.join(d, b))))
  .join(path.delimiter)

function createFakeServer(kind) {
  let currentPhase = 'init'
  const byPhase = new Map() // phase -> Map(path -> count)
  let holdMode = false
  let heldQueue = []
  let releasedCount = 0
  let countReleased = false

  const record = (pathname) => {
    if (!byPhase.has(currentPhase)) byPhase.set(currentPhase, new Map())
    const m = byPhase.get(currentPhase)
    m.set(pathname, (m.get(pathname) || 0) + 1)
  }

  // 12 inbox items: 1..3 running CI, 4..12 finished (passed)
  const items12 = Array.from({ length: 12 }, (_, idx) => {
    const n = idx + 1
    return { n, running: n <= 3, sha: `prsha${String(n).padStart(4, '0')}` }
  })

  // 50 pipelines: 0..1 running, 2..49 finished
  const now = Date.parse(FIXED_TIME)
  const pipes50 = Array.from({ length: 50 }, (_, i) => ({
    i,
    id: 1000 - i,
    uuid: `{00000000-0000-0000-0000-${String(1000 - i).padStart(12, '0')}}`,
    running: i < 2,
    failed: i >= 2 && i % 7 === 0,
    sha: `abc${String(i).padStart(4, '0')}`,
    ref: i % 4 ? 'main' : `feature/f${i}`,
    created: new Date(now - i * 600_000).toISOString(),
    updated: new Date(now - i * 600_000 + 300_000).toISOString()
  }))

  const handleRequest = (rq, rs) => {
    const u = new URL(rq.url, 'http://127.0.0.1')
    const p = u.pathname
    record(p)

    const send = (code, obj, extraHeaders = {}) => {
      const etag = `W/"${kind}-${p}-v1"`
      if (code === 200 && rq.headers['if-none-match'] === etag) {
        rs.writeHead(304, { ETag: etag, ...extraHeaders })
        rs.end()
        return
      }
      rs.writeHead(code, { 'Content-Type': 'application/json', ETag: etag, ...extraHeaders })
      rs.end(JSON.stringify(obj))
    }

    if (kind === 'github') {
      if (p === '/user') return send(200, { login: 'me' })
      if (p === '/search/issues') {
        const q = u.searchParams.get('q') || ''
        if (/is:merged/.test(q)) return send(200, { items: [] })
        const subset = /review-requested:/.test(q)
          ? items12.slice(0, 4)
          : /assignee:/.test(q)
            ? items12.slice(4, 6)
            : /author:/.test(q)
              ? items12.slice(6, 9)
              : items12
        return send(200, {
          items: subset.map((x) => ({
            html_url: `https://github.com/o/r/pull/${x.n}`,
            number: x.n,
            title: `PR ${x.n}`,
            repository_url: 'https://api.github.com/repos/o/r',
            user: { login: x.n >= 7 && x.n <= 9 ? 'me' : 'ann' },
            updated_at: FIXED_TIME,
            state: 'open',
            draft: false,
            labels: [],
            comments: 0,
            assignees: []
          }))
        })
      }
      let m = p.match(/^\/repos\/o\/r\/pulls\/(\d+)$/)
      if (m) {
        const x = items12.find((i) => i.n === +m[1]) || items12[0]
        return send(200, { number: x.n, state: 'open', head: { sha: x.sha }, base: { ref: 'main' } })
      }
      if (/^\/repos\/o\/r\/pulls\/\d+\/reviews$/.test(p)) {
        return send(200, [{ user: { login: 'ann' }, state: 'APPROVED' }])
      }
      m = p.match(/^\/repos\/o\/r\/commits\/(\w+)\/check-runs$/)
      if (m) {
        const x = items12.find((i) => i.sha === m[1])
        const running = x ? x.running : false
        return send(200, { check_runs: [{ status: running ? 'in_progress' : 'completed', conclusion: running ? null : 'success' }] })
      }
      if (/^\/repos\/o\/r\/commits\/\w+\/status$/.test(p)) return send(200, { statuses: [] })
      if (p === '/repos/o/r') return send(200, { permissions: { push: true } })
      if (p === '/repos/o/r/actions/runs') {
        return send(200, {
          workflow_runs: pipes50.map((x) => ({
            id: x.id,
            name: 'CI',
            display_title: `Commit ${x.sha}`,
            status: x.running ? 'in_progress' : 'completed',
            conclusion: x.running ? null : x.failed ? 'failure' : 'success',
            head_branch: x.ref,
            head_sha: x.sha,
            event: 'push',
            actor: { login: 'ann' },
            run_started_at: x.created,
            created_at: x.created,
            updated_at: x.updated,
            html_url: `https://github.com/o/r/actions/runs/${x.id}`
          }))
        })
      }
      return send(404, { message: 'no route ' + p })
    }

    if (kind === 'gitlab') {
      const gp = p.replace(/^\/api\/v4/, '')
      if (gp === '/user') return send(200, { username: 'me' })
      if (gp === '/merge_requests' || gp === '/projects/group%2Fproj/merge_requests') {
        if (u.searchParams.get('state') === 'merged') return send(200, [], { 'x-total': '0' })
        const after = u.searchParams.get('updated_after')
        let subset = items12
        if (u.searchParams.get('reviewer_username')) subset = items12.slice(0, 4)
        else if (u.searchParams.get('assignee_username')) subset = items12.slice(4, 6)
        else if (u.searchParams.get('author_username')) subset = items12.slice(6, 9)
        if (after && Date.parse(after) > Date.parse(FIXED_TIME)) subset = []
        return send(200, subset.map((x) => ({
          iid: x.n,
          project_id: 42,
          title: `MR ${x.n}`,
          author: { username: x.n >= 7 && x.n <= 9 ? 'me' : 'ann' },
          state: 'opened',
          web_url: `https://gitlab.example.test/group/proj/-/merge_requests/${x.n}`,
          references: { full: `group/proj!${x.n}` },
          source_branch: `s${x.n}`,
          target_branch: 'main',
          created_at: FIXED_TIME,
          updated_at: FIXED_TIME,
          reviewers: x.n <= 4 ? [{ username: 'me' }] : [],
          assignees: x.n >= 5 && x.n <= 6 ? [{ username: 'me' }] : [],
          head_pipeline: { status: x.running ? 'running' : 'success' }
        })), { 'x-total': String(subset.length) })
      }
      let m = gp.match(/^\/projects\/42\/merge_requests\/(\d+)$/)
      if (m) {
        const x = items12.find((i) => i.n === +m[1]) || items12[0]
        return send(200, { iid: x.n, sha: x.sha, updated_at: FIXED_TIME, head_pipeline: { status: x.running ? 'running' : 'success' } })
      }
      if (/^\/projects\/42\/merge_requests\/\d+\/approvals$/.test(gp)) {
        return send(200, { approvals_required: 1, approved_by: [], user_has_approved: false })
      }
      if (gp === '/projects/42') return send(200, { id: 42, permissions: { project_access: { access_level: 30 } } })
      if (gp === '/projects/42/protected_branches') return send(200, [])
      if (gp === '/projects/group%2Fproj/pipelines') {
        const after = u.searchParams.get('updated_after')
        let list = pipes50
        if (after) list = list.filter((x) => Date.parse(x.updated) >= Date.parse(after))
        return send(200, list.map((x) => ({
          id: x.id,
          status: x.running ? 'running' : x.failed ? 'failed' : 'success',
          ref: x.ref,
          sha: x.sha,
          source: 'push',
          created_at: x.created,
          updated_at: x.updated,
          web_url: `https://gitlab.example.test/group/proj/-/pipelines/${x.id}`
        })))
      }
      m = gp.match(/^\/projects\/group%2Fproj\/pipelines\/(\d+)$/)
      if (m) {
        const x = pipes50.find((i) => i.id === +m[1]) || pipes50[0]
        return send(200, {
          id: x.id,
          status: x.running ? 'running' : x.failed ? 'failed' : 'success',
          user: { username: 'ann', name: 'Ann' },
          duration: 300,
          finished_at: x.updated,
          name: null,
          tag: false
        })
      }
      m = gp.match(/^\/projects\/group%2Fproj\/pipelines\/(\d+)\/jobs$/)
      if (m) {
        const x = pipes50.find((i) => i.id === +m[1]) || pipes50[0]
        return send(200, ['build', 'test', 'deploy'].map((stage, k) => ({
          id: x.id * 10 + k,
          stage,
          name: stage,
          status: x.running && k === 2 ? 'running' : 'success'
        })))
      }
      m = gp.match(/^\/projects\/group%2Fproj\/repository\/commits\/(\w+)$/)
      if (m) return send(200, { title: `Commit ${m[1]}` })
      return send(404, { message: 'no route ' + gp })
    }

    if (kind === 'bitbucket') {
      const bp = p.replace(/^\/2\.0/, '')
      const meU = { uuid: '{me-1}', nickname: 'me', display_name: 'Me' }
      const annU = { uuid: '{ann-1}', nickname: 'ann', display_name: 'Ann' }
      const makePr = (x) => ({
        id: x.n,
        title: `PR ${x.n}`,
        state: 'OPEN',
        author: x.n >= 7 && x.n <= 9 ? meU : annU,
        reviewers: x.n <= 4 ? [meU] : [],
        participants: [{ user: annU, role: 'REVIEWER', approved: true }],
        source: { branch: { name: `s${x.n}` }, commit: { hash: x.sha } },
        destination: { branch: { name: 'main' }, repository: { full_name: 'ws/repo' } },
        links: { html: { href: `https://bitbucket.org/ws/repo/pull-requests/${x.n}` } },
        created_on: FIXED_TIME,
        updated_on: FIXED_TIME,
        comment_count: 0,
        draft: false
      })
      if (bp === '/user') return send(200, meU)
      if (bp === '/repositories/ws/repo/pullrequests') {
        if (/state=MERGED/.test(rq.url)) return send(200, { values: [] })
        return send(200, { values: items12.map(makePr) })
      }
      if (bp === `/pullrequests/${encodeURIComponent('{me-1}')}`) {
        return send(200, { values: items12.slice(6, 9).map(makePr) })
      }
      let m = bp.match(/^\/repositories\/ws\/repo\/pullrequests\/(\d+)\/statuses$/)
      if (m) {
        const x = items12.find((i) => i.n === +m[1]) || items12[0]
        return send(200, { values: [{ state: x.running ? 'INPROGRESS' : 'SUCCESSFUL' }] })
      }
      if (bp.startsWith('/user/permissions/repositories')) {
        return send(200, { values: [{ permission: 'write' }] })
      }
      if (bp === '/repositories/ws/repo/pipelines/') {
        return send(200, {
          values: pipes50.map((x) => ({
            uuid: x.uuid,
            build_number: x.id,
            state: x.running
              ? { name: 'IN_PROGRESS' }
              : { name: 'COMPLETED', result: { name: x.failed ? 'FAILED' : 'SUCCESSFUL' } },
            target: { type: 'pipeline_ref_target', ref_type: 'branch', ref_name: x.ref, commit: { hash: x.sha } },
            creator: annU,
            trigger: { name: 'PUSH' },
            created_on: x.created,
            completed_on: x.running ? null : x.updated,
            duration_in_seconds: x.running ? null : 300
          }))
        })
      }
      m = bp.match(/^\/repositories\/ws\/repo\/pipelines\/([^/]+)\/steps\/$/)
      if (m) {
        const uuid = decodeURIComponent(m[1])
        const x = pipes50.find((i) => i.uuid === uuid) || pipes50[0]
        return send(200, {
          values: [
            { uuid: `{step-${x.id}-1}`, name: 'Build', state: { name: 'COMPLETED', result: { name: 'SUCCESSFUL' } } },
            { uuid: `{step-${x.id}-2}`, name: 'Test', state: x.running ? { name: 'IN_PROGRESS' } : { name: 'COMPLETED', result: { name: x.failed ? 'FAILED' : 'SUCCESSFUL' } } }
          ]
        })
      }
      m = bp.match(/^\/repositories\/ws\/repo\/commit\/(\w+)$/)
      if (m) return send(200, { message: `Commit ${m[1]}` })
      return send(404, { message: 'no route ' + bp })
    }
    return send(404, { message: 'unknown kind ' + kind })
  }

  const server = http.createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://127.0.0.1')
    if (u.pathname === '/__phase') {
      currentPhase = u.searchParams.get('name') || 'init'
      rs.writeHead(200)
      rs.end('ok')
      return
    }
    if (holdMode) {
      heldQueue.push(() => {
        releasedCount += 1
        handleRequest(rq, rs)
      })
      return
    }
    if (countReleased) releasedCount += 1
    handleRequest(rq, rs)
  })

  return {
    server,
    getCounts: (phase) => {
      const m = byPhase.get(phase) || new Map()
      let total = 0
      for (const n of m.values()) total += n
      return { total, byPath: m }
    },
    startHold: () => {
      holdMode = true
      heldQueue = []
      releasedCount = 0
      countReleased = false
    },
    releaseHold: () => {
      holdMode = false
      countReleased = true
      const q = heldQueue
      heldQueue = []
      for (const fn of q) fn()
    },
    dropHeld: () => {
      holdMode = false
      heldQueue = []
    },
    getReleasedCount: () => releasedCount
  }
}

function setupRepo(dir, kind) {
  const host = { github: 'github.com', gitlab: 'gitlab.example.test', bitbucket: 'bitbucket.org' }[kind]
  const remotePath = { github: 'o/r', gitlab: 'group/proj', bitbucket: 'ws/repo' }[kind]
  const gcfg = path.join(dir, 'global.gitconfig')
  // Only answer credentials for this provider's host, so implied github.com stays unsigned for gitlab/bitbucket.
  fs.writeFileSync(
    gcfg,
    `[user]\n\tname = T\n\temail = t@example.test\n[init]\n\tdefaultBranch = main\n[credential]\n\thelper = "!f() { if [ \\"$1\\" = get ] && grep -q 'host=${host}'; then echo username=u; echo password=TESTTOKEN; fi; }; f"\n`
  )
  const repo = path.join(dir, 'repo')
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gcfg, GIT_CONFIG_NOSYSTEM: '1', PATH: CLEAN_PATH }
  execFileSync('git', ['init', '-q', repo], { env: gitEnv })
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n')
  execFileSync('git', ['add', '.'], { cwd: repo, env: gitEnv })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env: gitEnv })
  execFileSync('git', ['remote', 'add', 'origin', `https://${host}/${remotePath}.git`], { cwd: repo, env: gitEnv })
  return { gcfg, repo }
}

async function runProvider(kind) {
  const W = fs.mkdtempSync(path.join(os.tmpdir(), `gitx-baseline-${kind}-`))
  const cacheDir = path.join(W, 'cache')
  const storageFile = path.join(W, 'orca-storage.json')
  const fake = createFakeServer(kind)
  try {
    await new Promise((r) => fake.server.listen(0, '127.0.0.1', r))
    const port = fake.server.address().port
    const apiBase = kind === 'github'
      ? `http://127.0.0.1:${port}`
      : kind === 'bitbucket'
        ? `http://127.0.0.1:${port}/2.0`
        : `http://127.0.0.1:${port}/api/v4`
    const { gcfg, repo } = setupRepo(W, kind)

    const childEnv = {
      ...process.env,
      PATH: CLEAN_PATH,
      GIT_CONFIG_GLOBAL: gcfg,
      GIT_CONFIG_NOSYSTEM: '1',
      GITX_NO_BROWSER: '1',
      GIT_CONTROL_ORCA_BIN: path.join(ROOT, 'fake-orca.mjs'),
      GITX_API_KIND: kind,
      GITX_API_BASE: apiBase,
      BASELINE_CTRL_BASE: `http://127.0.0.1:${port}`
    }
    delete childEnv.GIT_CONTROL_GH_BIN
    delete childEnv.GIT_CONTROL_GLAB_BIN
    if (AFTER) {
      delete childEnv.GITX_CACHE
      childEnv.GITX_CACHE_DIR = cacheDir
    } else {
      delete childEnv.GITX_CACHE_DIR
      childEnv.GITX_CACHE = 'off'
    }

    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [THIS_FILE, '--child', 'main', repo, storageFile], {
        env: childEnv,
        stdio: ['ignore', 'inherit', 'inherit']
      })
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        reject(new Error(`${kind} main child timed out`))
      }, 30_000)
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (code !== 0) reject(new Error(`${kind} main child exited ${code}`))
        else resolve()
      })
    })

    for (const c of ['inbox-cold', 'inbox-quiet-cycle', 'pipelines-cold', 'pipelines-refresh']) {
      const { total, byPath } = fake.getCounts(c)
      console.log(`COUNT ${kind} ${c} ${total}`)
      if (VERBOSE) {
        for (const [p, n] of [...byPath.entries()].sort()) console.log(`  ${n} ${p}`)
      }
    }

    if (AFTER) {
      fake.startHold()
      const released = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [THIS_FILE, '--child', 'restart', repo, storageFile], {
          env: childEnv,
          stdio: ['ignore', 'inherit', 'inherit', 'ipc']
        })
        let answeredCount = null
        const holdTimer = setTimeout(() => fake.releaseHold(), 2000)
        const hardTimer = setTimeout(() => {
          child.kill('SIGTERM')
          reject(new Error(`${kind} restart child timed out`))
        }, 30_000)
        // The fake server holds every answer until holdTimer fires, so nothing is released during IPC delivery.
        child.on('message', (msg) => {
          if (msg === 'reviews-answered' && answeredCount === null) {
            clearTimeout(holdTimer)
            answeredCount = fake.getReleasedCount()
            fake.dropHeld()
          }
        })
        child.on('error', (err) => {
          clearTimeout(holdTimer)
          clearTimeout(hardTimer)
          reject(err)
        })
        child.on('exit', (code) => {
          clearTimeout(holdTimer)
          clearTimeout(hardTimer)
          fake.dropHeld()
          if (code !== 0) reject(new Error(`restart child exited ${code}`))
          else if (answeredCount === null) reject(new Error(`${kind} restart child exited without signaling reviews-answered`))
          else resolve(answeredCount)
        })
      })
      console.log(`COUNT ${kind} inbox-after-restart ${released}`)
    }
  } finally {
    fake.server.closeAllConnections?.()
    fake.server.close()
    try { fs.rmSync(W, { recursive: true, force: true }) } catch {}
  }
}

for (const kind of PROVIDERS) {
  await runProvider(kind)
}
