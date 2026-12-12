// Right-sidebar check: panel/sidebar.html (the narrow Git Control panel) at sidebar width, wired to the
// real worker on a throwaway repository that Orca reports as the focused workspace.
//   node sidebar.mjs <plugin folder> <screenshot folder>
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer-core'

const PLUGIN = process.argv[2]
const SHOTS = process.argv[3]
mkdirSync(SHOTS, { recursive: true })
// Chrome where each OS puts it (or CHROME=/path/to/chrome)
const CHROME = process.env.CHROME || { win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe', darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }[process.platform] || '/usr/bin/google-chrome'

const root = mkdtempSync(path.join(tmpdir(), 'gitx-side-'))
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'global.gitconfig') // never the person's real config
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Side Tester\n\temail = side@e2e.test\n')
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONTROL_ORCA_BIN = fileURLToPath(new URL('./fake-orca.mjs', import.meta.url)) // never the person's real Orca (paired servers)
// Hide gh/glab: the test must never reach the person's real GitHub/GitLab accounts.
process.env.PATH = process.env.PATH.split(path.delimiter).filter((d) => !['gh.exe', 'glab.exe', 'gh', 'glab'].some((b) => { try { return statSync(path.join(d, b)).isFile() } catch { return false } })).join(path.delimiter)
delete process.env.GIT_CONTROL_GH_BIN
delete process.env.GIT_CONTROL_GLAB_BIN
process.env.GITX_NO_BROWSER = '1'
process.env.GITX_CACHE = 'off'
delete process.env.GITX_CACHE_DIR
let browser = null
const results = []
try {
  const origin = path.join(root, 'origin.git')
  const repo = path.join(root, 'app')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim()
  for (let i = 1; i <= 4; i++) {
    writeFileSync(path.join(repo, `f${i}.txt`), `${i}\n`)
    g('add', '.')
    g('commit', '-qm', `Commit number ${i}`)
  }
  g('remote', 'add', 'origin', origin)
  g('push', '-qu', 'origin', 'main')
  for (let i = 0; i < 18; i++) {
    writeFileSync(path.join(repo, 'f5.txt'), `${i}\n`)
    g('add', '.')
    g('commit', '-qm', `Not pushed yet ${i}`)
  }
  writeFileSync(path.join(repo, 'f1.txt'), 'changed\n')
  const repo2 = path.join(root, 'other')
  execFileSync('git', ['init', '-q', '-b', 'main', repo2])
  writeFileSync(path.join(repo2, 'o.txt'), 'o\n')
  execFileSync('git', ['add', '.'], { cwd: repo2 })
  execFileSync('git', ['commit', '-qm', 'Other project'], { cwd: repo2 })
  let focusedRepo = repo
  let slowStatus = 0
  let slowReviews = 0
  let reviewsOverride = null
  let pipelinesOverride = null
  let pipeWatchOverride = null
  let holdConfigList = null
  let gitGate = null
  let rewrite = null // { from, to }: requests naming the locator `from` run on the local repository `to`, except the ones recorded as sent
  const RAW = new Set(['reviews.detail', 'reviews.act', 'reviews.queue'])

  const { default: activate } = await import(pathToFileURL(path.join(PLUGIN, 'worker/main.mjs')).href)
  const handlers = {}
  activate({
    api: { major: 1, minor: 3 },
    log() {},
    panels: { handle: (n, f) => (handlers[n] = f), post() {} },
    commands: { register: () => ({}) },
    events: { on: () => ({}) },
    host: {
      has: (m) => ['settings.get', 'workspace.list', 'workspace.readContext'].includes(m),
      call: async (m) => {
        if (m === 'workspace.list') return { workspaces: [{ name: 'main', branch: 'main', path: repo }, { name: 'other', branch: 'main', path: repo2 }] }
        if (m === 'workspace.readContext') return { displayName: focusedRepo === repo ? 'main' : 'other', branch: 'main', terminals: [] }
        return { settings: {} }
      }
    }
  })

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true })
  const page = await browser.newPage()
  await page.setViewport({ width: 340, height: 820 })
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  // Review & MR without any real account: a made-up list with long titles and paths
  const now = Date.now() / 1000
  const fakeReviews = {
    items: [
      { provider: 'gitlab', host: 'gitlab.example.test', url: 'https://gitlab.example.test/a/b/-/merge_requests/240', number: 240, projectId: 1, title: 'feat(approval): server decisionLevel + apv levels from all primary roles (TASK-128)', repo: 'eec/eec-custom/phase2/develop/web/ecustom-web', author: 'dev', source: 'task/TASK-128-apv-decision-level-remaining-modules', target: 'dev', updated: now, roles: ['assigned'], ci: 'passed' },
      { provider: 'github', host: 'github.com', url: 'https://github.com/o/r/pull/1', number: 1, title: 'feature : update hero ui and fix redux', repo: 'o/r', author: 'top', updated: now, roles: ['review'] }
    ],
    providers: [],
    errors: [],
    repoPath: null,
    repoHost: null
  }
  const realMoreMerged = handlers['reviews.moreMerged']
  const fakeMoreMerged = { items: [], moreMerged: false }
  const fakePipelines = {
    kind: 'gitlab',
    host: 'gitlab.example.test',
    branch: null,
    web: 'https://gitlab.example.test/a/b/-/pipelines',
    items: [],
    cache: { at: Date.now(), interval: null, failed: false, fromCache: true },
    holds: []
  }
  const dispatchRequest = async (name, input) => {
    try {
      if (name === '__ping') return { out: true }
      if (name === 'reviews.list') {
        if (reviewsOverride) {
          const out = typeof reviewsOverride === 'function' ? await reviewsOverride(input) : reviewsOverride
          return { out }
        }
        return (slowReviews && (await new Promise((res) => setTimeout(res, slowReviews))), { out: fakeReviews })
      }
      if (name === 'reviews.moreMerged' && handlers['reviews.moreMerged'] === realMoreMerged) {
        return { out: fakeMoreMerged }
      }
      if (name === 'git' && input?.op === 'pipelines') {
        if (pipelinesOverride) {
          const out = typeof pipelinesOverride === 'function' ? await pipelinesOverride(input) : pipelinesOverride
          return { out }
        }
        return { out: fakePipelines }
      }
      if (name === 'git' && input?.op === 'ciStatus') {
        return { out: { state: null } }
      }
      if (name === 'git' && input?.op === 'configList' && holdConfigList) {
        await holdConfigList()
      }
      if (name === 'pipelines.watch' && pipeWatchOverride) {
        const out = typeof pipeWatchOverride === 'function' ? await pipeWatchOverride(input) : pipeWatchOverride
        return { out }
      }
      if (name === 'git' && gitGate) await gitGate(input)
      if (slowStatus && name === 'git' && input?.op === 'status') await new Promise((res) => setTimeout(res, slowStatus))
      if (rewrite && !RAW.has(name)) input = Object.fromEntries(Object.entries(input || {}).map(([k, v]) => [k, v === rewrite.from ? rewrite.to : v]))
      return { out: await handlers[name](input) }
    } catch (e) {
      return { error: e.message }
    }
  }
  await page.exposeFunction('__orcaRequest', dispatchRequest)
  await page.evaluateOnNewDocument(() => {
    document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'))
    const nativeSI = window.setInterval.bind(window)
    const nativeCI = window.clearInterval.bind(window)
    const nativeST = window.setTimeout.bind(window)
    window.__allIntervals = []
    window.__watchHandled = 0
    window.__pipesHandled = 0
    window.__reviewsHandled = 0
    window.__moreMergedHandled = 0
    window.__detailHandled = 0
    window.setInterval = (fn, ms, ...a) => {
      const id = nativeSI(fn, ms, ...a)
      if (typeof fn === 'function') window.__allIntervals.push({ id, fn: () => fn(...a), ms: Number(ms) || 0, cleared: false })
      return id
    }
    window.clearInterval = (id) => {
      for (const it of window.__allIntervals) if (it.id === id) it.cleared = true
      return nativeCI(id)
    }
    const listeners = new Map()
    const hostListeners = new Map()
    window.__post = (name, data) => {
      for (const fn of listeners.get(name) || []) fn(data)
    }
    window.__emitOrca = (name, data) => {
      for (const fn of hostListeners.get(name) || []) fn(data)
    }
    window.orca = Object.freeze({
      api: { major: 1, minor: 3 },
      locale: 'en',
      plugin: {
        request: async (name, input) => {
          try {
            const r = await window.__orcaRequest(name, input ?? null)
            if (r.error) throw new Error(r.error)
            return r.out
          } finally {
            if (name === 'pipelines.watch' && input?.visible) nativeST(() => window.__watchHandled++, 0)
            if (name === 'git' && input?.op === 'pipelines') nativeST(() => window.__pipesHandled++, 0)
            if (name === 'reviews.list') nativeST(() => window.__reviewsHandled++, 0)
            if (name === 'reviews.moreMerged') nativeST(() => window.__moreMergedHandled++, 0)
            if (name === 'reviews.detail') nativeST(() => window.__detailHandled++, 0)
          }
        },
        on: (name, fn) => {
          if (!listeners.has(name)) listeners.set(name, new Set())
          listeners.get(name).add(fn)
          return { dispose: () => listeners.get(name)?.delete(fn) }
        }
      },
      host: { has: () => false, call: async () => ({}) },
      on: (name, fn) => {
        if (!hostListeners.has(name)) hostListeners.set(name, new Set())
        hostListeners.get(name).add(fn)
        return { dispose: () => hostListeners.get(name)?.delete(fn) }
      }
    })
  })
  const html = readFileSync(path.join(PLUGIN, 'panel/sidebar.html'), 'utf8')
  await page.setRequestInterception(true)
  page.on('request', (req) => (new URL(req.url()).hostname === 'gitx.test' ? req.respond({ status: 200, contentType: 'text/html', body: html }) : req.respond({ status: 404, body: '' })))
  await page.goto('http://gitx.test/sidebar.html', { waitUntil: 'domcontentloaded' })

  const until = async (fn, label, ms = 10000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try {
        if (await fn()) return
      } catch {}
      await new Promise((r) => setTimeout(r, 150))
    }
    throw new Error('timed out: ' + label)
  }
  const step = async (name, fn) => {
    try {
      await fn()
      results.push([true, name])
      console.log('PASS ', name)
    } catch (e) {
      results.push([false, name])
      console.log('FAIL ', name, '\n     ', e.message)
      await page.screenshot({ path: path.join(SHOTS, 'side-FAIL.png') }).catch(() => {})
    }
  }

  await step('follows the focused project and shows its changes', async () => {
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'app'), 'repo name app')
    await until(() => page.$$eval('#main .item', (r) => r.some((x) => x.textContent.includes('f1.txt'))), 'changed file listed')
  })
  await step('push count on the Push button (green arrow), toolbar fits', async () => {
    await until(() => page.$eval('#toolbar [data-op="push"] .tb-count', (c) => c.textContent.includes('18')), 'push 18')
    const fit = await page.$eval('#toolbar [data-op="push"]', (b) => { const r = b.getBoundingClientRect(); const c = b.querySelector('.tb-count').getBoundingClientRect(); return c.right <= r.right - 2 && b.scrollWidth <= b.clientWidth + 1 })
    if (!fit) throw new Error('the push count runs outside its button')
    // every toolbar button inside the panel, at a few sidebar widths
    for (const w of [300, 340, 353, 400]) {
      await page.setViewport({ width: w, height: 820 })
      await new Promise((r) => setTimeout(r, 150))
      const out = await page.$$eval('#toolbar > button', (bs) => bs.filter((b) => b.getBoundingClientRect().right > innerWidth - 1 || b.getBoundingClientRect().left < 0).length)
      if (out) throw new Error(`${out} toolbar button(s) cut off at ${w}px`)
    }
    await page.setViewport({ width: 340, height: 820 })
    const over = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)
    if (over) throw new Error('the panel scrolls sideways')
  })
  await step('one button opens the full Git Control tab', async () => {
    if (!(await page.$('#toolbar [title="Open Git Control in a full tab"]'))) throw new Error('no open-in-tab button')
  })
  await page.screenshot({ path: path.join(SHOTS, 'side-panel.png') })
  await step('a section head folds its files and opens them again', async () => {
    await page.evaluate(() => [...document.querySelectorAll('.fold-head')].find((h) => h.textContent.includes('Changes')).click())
    await until(() => page.$$eval('#main .item', (r) => !r.some((x) => x.textContent.includes('f1.txt'))), 'files hidden')
    await page.evaluate(() => [...document.querySelectorAll('.fold-head')].find((h) => h.textContent.includes('Changes')).click())
    await until(() => page.$$eval('#main .item', (r) => r.some((x) => x.textContent.includes('f1.txt'))), 'files back')
  })
  await step('a wide sidebar keeps its own layout: repository, toolbar and branch on separate rows', async () => {
    await page.setViewport({ width: 935, height: 820 })
    await new Promise((r) => setTimeout(r, 300))
    const box = (sel) => page.$eval(sel, (e) => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width } })
    const repo = await box('#repoBtn')
    const tb = await box('#toolbar')
    const chip = await box('.branch-chip')
    const tabs = await box('#tabs')
    if (!(chip.w > 40)) throw new Error('branch chip hidden')
    if (!(tb.top >= repo.bottom - 1 && chip.top >= tb.bottom - 1 && tabs.top >= chip.bottom - 1)) throw new Error('rows overlap: ' + JSON.stringify({ repo, tb, chip, tabs }))
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) throw new Error('scrolls sideways')
    await page.screenshot({ path: path.join(SHOTS, 'side-wide.png') })
    await page.setViewport({ width: 340, height: 820 })
  })
  await step('switching projects shows a loading skeleton, then the new project; coming back restores the tab', async () => {
    await page.evaluate(() => [...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('Stash')).click())
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Stash')), 'on Stash')
    focusedRepo = repo2
    slowStatus = 1200
    await page.evaluate(() => document.querySelector('#toolbar [data-op="refresh"]').click())
    await until(() => page.$('.repo-loading').then(Boolean), 'skeleton while the other project loads', 4000)
    slowStatus = 0
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'other'), 'other project shown')
    if (await page.$('.repo-loading')) throw new Error('skeleton stayed after loading')
    focusedRepo = repo
    await page.evaluate(() => document.querySelector('#toolbar [data-op="refresh"]').click())
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'app'), 'back to app', 15000)
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Stash')), 'remembered tab (Stash) for app')
  })
  await step('Review & MR fits the sidebar: one row per request, no sideways scroll', async () => {
    await page.evaluate(() => [...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('MR / PR')).click())
    await until(() => page.$$eval('.review-row', (r) => r.length === 2), 'two requests listed')
    const rows = await page.$$eval('.review-row', (rs) => rs.map((r) => { const a = r.querySelector('.review-actions').getBoundingClientRect(); const t = r.querySelector('.review-title').getBoundingClientRect(); return { sameLine: a.top < t.bottom + 30, h: r.getBoundingClientRect().height } }))
    if (rows.some((x) => !x.sameLine)) throw new Error('row actions dropped to their own line: ' + JSON.stringify(rows))
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)) throw new Error('scrolls sideways')
    await page.screenshot({ path: path.join(SHOTS, 'side-reviews.png') })
  })
  // ---------- the branch row: Create button and merge request pill ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const realResolve = handlers['repo.resolve']
  const mr = { n: 0, answer: { eligible: true, kind: 'gitlab', items: [] }, delay: 0, fail: false, hold: null }
  handlers['mr.branch'] = async () => {
    mr.n++
    const answer = mr.answer
    const held = mr.hold
    mr.hold = null
    const branch = g('branch', '--show-current')
    if (held) return await held.then(() => ({ branch, source: branch, defaultBranch: 'main', eligible: true, kind: 'gitlab', items: [] })) // one answer that comes last
    if (mr.delay) await sleep(mr.delay)
    if (mr.fail) throw ((mr.lastFail = branch), new Error('lookup failed'))
    return { branch, source: branch, defaultBranch: 'main', ...answer }
  }
  const row = () =>
    page.evaluate(() => ({
      chip: !!document.querySelector('#branchLine .branch-chip'),
      overview: !!document.querySelector('#branchLine .rov-nav-btn'),
      button: document.querySelector('#branchLine .mr-create-btn')?.textContent.trim() ?? null,
      afterOverview: document.querySelector('#branchLine .rov-nav-btn')?.nextElementSibling?.classList.contains('mr-create-btn') || false,
      pill: document.querySelector('#branchLine .mr-pill')?.textContent.replace(/\s+/g, ' ').trim() ?? null,
      branch: document.querySelector('#branchLine .branch-chip .ellipsis')?.textContent ?? null,
      toast: [...document.querySelectorAll('#toasts .toast')].filter((e) => !/^Refreshed/.test(e.textContent)).length // the Refresh button's own tick does not count
    }))
  const refresh = () => page.evaluate(() => document.querySelector('#toolbar [data-op="refresh"]').click())
  /** A new answer for the branch the test repository is on, asked for by the toolbar's Refresh. */
  const ask = async (answer, { delay = 0, fail = false } = {}) => {
    Object.assign(mr, { answer, delay, fail })
    const now = g('branch', '--show-current')
    if (now) await rowIs((r) => r.branch === now, 'the row shows ' + now) // the status is in before the lookup is asked
    const before = mr.n
    await refresh()
    await until(() => mr.n > before, 'the lookup was asked')
  }
  const rowIs = (test, label) => until(async () => test(await row()), label)
  await page.evaluate(() => [...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('Changes')).click())
  g('switch', '-qc', 'feature-x')
  g('push', '-qu', 'origin', 'feature-x')
  await step('branch row: create button', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [] })
    await rowIs((r) => r.branch === 'feature-x' && r.button === 'Create MR', 'Create MR on GitLab')
    if (!(await row()).afterOverview) throw new Error('the button is not right after Repo Overview')
    await ask({ eligible: true, kind: 'github', items: [] })
    await rowIs((r) => r.button === 'Create PR', 'Create PR on GitHub')
    await ask({ eligible: true, kind: 'gitlab', defaultBranch: null, items: [] })
    await rowIs((r) => r.button === 'Create MR', 'the button when the default branch is unknown')
  })
  await step('branch row: pill', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [{ provider: 'gitlab', number: 12, draft: false, title: 'Feature x' }] })
    await rowIs((r) => r.pill === '!12' && r.button === null, 'pill !12 and no button')
  })
  await step('branch row: draft pill', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [{ provider: 'gitlab', number: 12, draft: true, title: 'Feature x' }] })
    await rowIs((r) => r.pill === '!12 Draft', 'pill with Draft')
  })
  await step('branch row: +N', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [{ provider: 'gitlab', number: 15, title: 'b' }, { provider: 'gitlab', number: 12, title: 'a' }] })
    await rowIs((r) => r.pill === '!15 +1', 'pill !15 +1')
  })
  await step('branch row: nothing while pending', async () => {
    g('switch', '-qc', 'feature-y')
    await ask({ eligible: true, kind: 'gitlab', items: [] }, { delay: 2000 })
    await sleep(300)
    const r = await row()
    if (r.branch !== 'feature-y' || !r.chip || !r.overview || r.button || r.pill || r.toast) throw new Error('the row waited or drew too early: ' + JSON.stringify(r))
    await rowIs((x) => x.button === 'Create MR', 'the button after the answer')
    g('switch', '-q', 'feature-x')
    await refresh()
    await rowIs((x) => x.branch === 'feature-x', 'back on feature-x')
  })
  await step('branch row: button when the lookup fails', async () => {
    g('switch', '-qc', 'feature-f1') // no earlier answer for it: a failed one is drawn
    await ask({ eligible: true, kind: 'gitlab', items: [], failed: true })
    await rowIs((r) => r.button === 'Create MR', 'the button after failed: true')
    if ((await row()).toast) throw new Error('a toast was shown')
    g('switch', '-qc', 'feature-f2')
    await ask({ eligible: false, kind: 'gitlab', items: [], failed: true })
    await rowIs((r) => r.button === null && r.pill === null, 'nothing when not eligible and failed')
    g('switch', '-qc', 'feature-z')
    await ask({ eligible: true, kind: 'gitlab', items: [] }, { fail: true })
    await sleep(500)
    const r = await row()
    if (r.branch !== 'feature-z' || r.button || r.pill || r.toast) throw new Error('the rejected request drew something: ' + JSON.stringify(r))
    g('switch', '-q', 'feature-x')
    mr.fail = false
  })
  await step('branch row: a failed lookup keeps the pill', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [{ provider: 'gitlab', number: 12, draft: false, title: 'Feature x' }] })
    await rowIs((r) => r.pill === '!12', 'pill !12')
    await ask({ eligible: true, kind: 'gitlab', items: [], failed: true })
    await sleep(500)
    const r = await row()
    if (r.pill !== '!12' || r.button) throw new Error('the failed answer replaced the pill: ' + JSON.stringify(r))
    let before = mr.n
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await sleep(800)
    if (mr.n !== before) throw new Error('asked again at once')
    mr.answer = { eligible: true, kind: 'gitlab', items: [{ provider: 'gitlab', number: 12, draft: false, title: 'Feature x' }] }
    await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 31 * 1000 })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await until(() => mr.n > before, 'asked again after 31 seconds')
  })
  await step('branch row: a failed lookup for another project drops the pill', async () => {
    const item = { provider: 'gitlab', number: 12, draft: false, title: 'Feature x' }
    await ask({ eligible: true, kind: 'gitlab', project: 'gitlab.example.test/a/b', items: [item] })
    await rowIs((r) => r.pill === '!12', 'pill !12')
    await ask({ eligible: true, kind: 'gitlab', project: 'gitlab.example.test/other/c', items: [], failed: true })
    await rowIs((r) => r.pill === null && r.button === 'Create MR', 'the button, not the old project\'s pill')
  })
  await step('branch row: not signed in drops the pill and is not asked again soon', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [{ provider: 'gitlab', number: 12, draft: false, title: 'Feature x' }] })
    await rowIs((r) => r.pill === '!12', 'pill !12')
    await ask({ eligible: true, kind: 'gitlab', items: [], failed: true, noLogin: true })
    await rowIs((r) => r.pill === null && r.button === 'Create MR', 'the button after signing out')
    const before = mr.n
    await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 31 * 1000 })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await sleep(800)
    if (mr.n !== before) throw new Error('asked again after 30 seconds without a sign-in')
  })
  await step('branch row: nothing when not eligible', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [] })
    await rowIs((r) => r.button === 'Create MR', 'button first')
    await ask({ eligible: false, items: [] })
    await rowIs((r) => r.button === null && r.pill === null, 'neither element')
  })
  await step('branch row: follows a switch made outside', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [{ provider: 'gitlab', number: 12, title: 'a' }] })
    await rowIs((r) => r.pill === '!12', 'pill for feature-x')
    Object.assign(mr, { answer: { eligible: true, kind: 'gitlab', items: [] }, delay: 0, fail: false })
    g('switch', '-qc', 'other')
    await rowIs((r) => r.branch === 'other' && r.button === 'Create MR' && r.pill === null, 'other with the button, after the poll')
    // an answer for another branch than the one shown is not drawn
    mr.answer = { eligible: true, kind: 'gitlab', items: [], branch: 'somewhere-else' }
    g('switch', '-qc', 'third')
    await rowIs((r) => r.branch === 'third', 'on third')
    await sleep(500)
    const r = await row()
    if (r.button || r.pill) throw new Error('an answer for another branch was drawn: ' + JSON.stringify(r))
    g('switch', '-q', 'feature-x')
  })
  await step('branch row: asks again after 5 minutes', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [] })
    await rowIs((r) => r.branch === 'feature-x' && r.button === 'Create MR', 'settled')
    await sleep(500)
    let before = mr.n
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await sleep(800)
    if (mr.n !== before) throw new Error('asked again without 5 minutes passing')
    await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 6 * 60 * 1000 })
    before = mr.n
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await until(() => mr.n === before + 1, 'one more lookup after 6 minutes')
    await sleep(500)
    if (mr.n !== before + 1) throw new Error('more than one lookup: ' + (mr.n - before))
  })
  await step('branch row: asks again after a detached HEAD', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [{ provider: 'gitlab', number: 12, title: 'a' }] })
    await rowIs((r) => r.pill === '!12', 'pill')
    g('switch', '-q', '--detach')
    await rowIs((r) => r.button === null && r.pill === null, 'nothing on a detached HEAD')
    Object.assign(mr, { answer: { eligible: true, kind: 'gitlab', items: [] }, delay: 0, fail: false })
    const before = mr.n
    g('switch', '-q', 'feature-x')
    await rowIs((r) => r.branch === 'feature-x' && r.button === 'Create MR' && r.pill === null, 'the button, not the old pill')
    if (mr.n <= before) throw new Error('no new lookup after the detached HEAD')
  })
  await page.screenshot({ path: path.join(SHOTS, 'side-branch-row.png') })

  // ---------- the pill opens a working detail sheet ----------
  const { locator } = await import(pathToFileURL(path.join(PLUGIN, 'worker/hosts.mjs')).href)
  const rec = { detail: [], act: [], queue: [] }
  const detailOf = (over = {}) => ({ state: 'open', draft: false, title: 'Feature x', body: 'What changed', source: 'feature-x', target: 'main', author: 'someone', created: Date.now() / 1000, url: 'https://gitlab.example.test/a/b/-/merge_requests/12', headSha: 'abc1234def', commits: [], comments: [], stats: { files: 1, add: 1, del: 0 }, approvals: { required: 1, given: 0 }, reviewers: [], assignees: [], labels: [], myApproved: false, canApprove: true, canUnapprove: false, merge: { ready: false, canAuto: false, ci: 'running', reason: 'The pipeline is running' }, ...over })
  handlers['reviews.detail'] = async (i) => (rec.detail.push(i), detailOf())
  handlers['reviews.act'] = async (i) => (rec.act.push(i), { state: 'open' })
  handlers['reviews.queue'] = async (i) => (rec.queue.push(i), { jobs: [] })
  const mrItem = (over = {}) => ({ provider: 'gitlab', host: 'gitlab.example.test', url: 'https://gitlab.example.test/a/b/-/merge_requests/12', number: 12, projectId: 1, title: 'Feature x', repo: 'a/b', author: 'someone', source: 'feature-x', target: 'main', draft: false, roles: ['repo'], me: 'dev', created: 1, ...over })
  const closeSheets = () => page.evaluate(() => document.querySelectorAll('.sheet-close').forEach((b) => b.click()))
  const reset = () => Object.assign(rec, { detail: [], act: [], queue: [] })
  const pressPill = async (item) => {
    Object.assign(mr, { answer: { eligible: true, kind: 'gitlab', items: [item] }, delay: 0, fail: false })
    await ask(mr.answer)
    await rowIs((r) => r.pill === '!12', 'the pill')
    reset()
    await page.evaluate(() => document.querySelector('#branchLine .mr-pill').click())
  }
  await step('pill: opens the detail sheet', async () => {
    await pressPill(mrItem())
    await until(() => page.$eval('.sheet .sheet-title', (e) => e.textContent.startsWith('!12')), 'sheet titled !12')
    await until(() => rec.detail.length >= 1 && page.$('.sheet .mrd-head'), 'detail loaded')
    if (rec.detail[0].number !== 12) throw new Error('detail got ' + JSON.stringify(rec.detail[0]))
    await closeSheets()
  })
  await step('pill: approve works without the list', async () => {
    await page.evaluate(() => localStorage.clear())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await rowIs((r) => r.pill === '!12', 'the pill after a fresh page')
    const errs = errors.length
    reset()
    await page.evaluate(() => document.querySelector('#branchLine .mr-pill').click())
    await until(() => page.$('.sheet .mrw-approve'), 'approve button')
    await page.evaluate(() => document.querySelector('.sheet .mrw-approve').click())
    await until(() => rec.act.length === 1, 'one approve')
    await sleep(1500)
    if (errors.length !== errs || (await page.$('#toasts .toast.error'))) throw new Error('an error showed: ' + errors.slice(errs).join(' | '))
    if (rec.act[0].action !== 'approve' || rec.act[0].number !== 12) throw new Error('act got ' + JSON.stringify(rec.act[0]))
    await closeSheets()
  })
  await step('pill: own merge request offers the author\'s actions', async () => {
    const bar = async (item) => {
      await pressPill(item)
      await until(() => page.$('.sheet .mrd-bar'), 'decision bar')
      const out = await page.$eval('.sheet .mrd-bar', (b) => ({ text: b.textContent, buttons: [...b.querySelectorAll('button')].map((x) => x.textContent.trim()) }))
      await closeSheets()
      return out
    }
    const own = await bar(mrItem({ roles: ['repo', 'mine'] }))
    const other = await bar(mrItem({ roles: ['repo'] }))
    if (!own.text.includes('Your own merge request') || own.buttons.includes('Request changes') || !own.buttons.includes('Comment')) throw new Error('own: ' + JSON.stringify(own))
    if (other.text.includes('Your own') || !other.buttons.includes('Request changes')) throw new Error('other: ' + JSON.stringify(other))
  })
  await step('pill: queued merge works', async () => {
    await pressPill(mrItem())
    await until(() => page.$('.sheet .mrw-merge-btn'), 'merge button')
    await page.evaluate(() => document.querySelector('.sheet .mrw-merge-btn').click())
    await until(() => rec.queue.length === 1, 'one queued merge')
    if (rec.queue[0].items?.[0]?.number !== 12) throw new Error('queue got ' + JSON.stringify(rec.queue[0]))
    await closeSheets()
  })
  await step('pill: requests carry the locator', async () => {
    const LOC = locator('test-host', repo)
    handlers['repo.resolve'] = async () => ({ focused: LOC, workspaces: [{ name: 'main', branch: 'main', path: LOC, repoName: 'app', main: true }] })
    rewrite = { from: LOC, to: repo }
    focusedRepo = repo
    await page.evaluate(() => localStorage.clear())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'app'), 'the server repository is shown')
    Object.assign(mr, { answer: { eligible: true, kind: 'gitlab', items: [mrItem()] }, delay: 0, fail: false })
    await ask(mr.answer)
    await rowIs((r) => r.pill === '!12', 'the pill on the server repository')
    reset()
    await page.evaluate(() => document.querySelector('#branchLine .mr-pill').click())
    await until(() => page.$('.sheet .mrw-approve') && page.$('.sheet .mrw-merge-btn'), 'sheet buttons')
    await page.evaluate(() => document.querySelector('.sheet .mrw-merge-btn').click())
    await until(() => rec.queue.length === 1, 'queued')
    await page.evaluate(() => document.querySelector('.sheet .mrw-approve').click())
    await until(() => rec.act.length === 1, 'approved')
    for (const [name, list] of [['reviews.detail', rec.detail], ['reviews.queue', rec.queue], ['reviews.act', rec.act]]) {
      if (!list.length || list.some((i) => i.locator !== LOC)) throw new Error(`${name} did not carry the locator: ` + JSON.stringify(list.map((i) => i.locator)))
    }
    await closeSheets()
    rewrite = null
    handlers['repo.resolve'] = realResolve
    await page.evaluate(() => localStorage.clear())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'app'), 'back on the local repository')
  })
  await page.screenshot({ path: path.join(SHOTS, 'side-pill-sheet.png') })

  // ---------- the dialog opened from the button ----------
  const mi = { calls: [], fn: null }
  const created = []
  handlers['mr.info'] = async (i) => (mi.calls.push(i), mi.fn(i))
  handlers['mr.people'] = async () => ({ via: null, people: [] })
  handlers['mr.create'] = async (i) => (created.push(i), { created: true, number: 12, url: 'https://gitlab.example.test/a/b/-/merge_requests/12' })
  const infoOf = (over = {}) => ({ source: 'feature-x', sourceRef: 'feature-x', oid: 'abc1234', target: 'main', remote: 'origin', upstream: 'origin/feature-x', needsPush: false, reverse: 0, kind: 'gitlab', host: 'gitlab.example.test', path: 'a/b', web: 'https://gitlab.example.test/a/b', commits: ['Add b'], defaults: { title: 'Add b', body: '- Add b', draft: false }, tools: { cli: 'glab', installed: true, signedIn: false, gitLogin: false, canInstall: false, via: 'git' }, defaultBranch: 'main', remoteSource: 'feature-x', targets: ['main', 'develop', 'release'], ...over })
  const route = () =>
    page.evaluate(() => {
      const r = document.querySelector('.mr-dialog .mr-route')
      if (!r) return null
      const refs = [...r.querySelectorAll('.ref-t')].map((e) => e.textContent)
      const tgt = r.querySelector('.mr-target')
      return [refs[0], tgt ? tgt.value || tgt.placeholder : refs[1]]
    })
  const dlg = () =>
    page.evaluate(() => {
      const d = document.querySelector('.mr-dialog')
      if (!d) return null
      const btn = (re) => [...d.querySelectorAll('button')].find((b) => re.test(b.textContent))
      return { notice: d.querySelector('.mr-pair-note')?.textContent || '', create: btn(/Create now|Set up/)?.disabled, link: btn(/Open link/)?.disabled, ai: btn(/Write with AI/)?.disabled, review: btn(/Review with AI first/)?.disabled }
    })
  const closeDialog = async () => {
    await page.evaluate(() => [...document.querySelectorAll('.mr-dialog button')].find((b) => ['Cancel', 'Close'].includes(b.textContent.trim()))?.click())
    await until(async () => !(await page.$('.mr-dialog')), 'dialog closed')
  }
  const openFromButton = async (answer) => {
    mi.fn = typeof answer === 'function' ? answer : () => answer
    mi.calls.length = 0
    created.length = 0
    Object.assign(mr, { answer: { eligible: true, kind: 'gitlab', items: [] }, delay: 0, fail: false })
    await ask(mr.answer)
    await rowIs((r) => r.button === 'Create MR', 'the button')
    await page.evaluate(() => document.querySelector('#branchLine .mr-create-btn').click())
  }
  await step('dialog: opens from the button', async () => {
    await openFromButton(infoOf())
    await until(() => page.$('.mr-dialog'), 'dialog')
    const r = await route()
    if (r[0] !== 'feature-x' || r[1] !== 'main') throw new Error('route ' + JSON.stringify(r))
    if (mi.calls[0].defaultTarget !== true || 'target' in mi.calls[0]) throw new Error('mr.info got ' + JSON.stringify(mi.calls[0]))
    if (created.length) throw new Error('something was created')
    await closeDialog()
  })
  await step('dialog: empty pair opens disabled', async () => {
    await openFromButton(infoOf({ commits: [], reverse: 3 }))
    await until(() => page.$('.mr-dialog'), 'dialog')
    const r = await route()
    const d = await dlg()
    if (r[0] !== 'feature-x' || r[1] !== 'main') throw new Error('route ' + JSON.stringify(r))
    if (!d.notice.includes('nothing to merge into main') || !d.create || !d.link) throw new Error('dialog ' + JSON.stringify(d))
    await sleep(300)
    if (mi.calls.length !== 1) throw new Error('mr.info was asked ' + mi.calls.length + ' times')
    await closeDialog()
  })
  await step('dialog: unknown default asks for a target', async () => {
    await openFromButton(infoOf({ target: null, targetRef: null, defaultBranch: null, commits: [], reverse: 0, defaults: undefined, targets: ['trunk'] }))
    await until(() => page.$('.mr-dialog'), 'dialog')
    const r = await route()
    const d = await dlg()
    if (r[0] !== 'feature-x' || !/Choose a branch/.test(r[1])) throw new Error('route ' + JSON.stringify(r))
    if (!d.notice.includes('Choose the branch to merge into.') || !d.create || !d.link || !d.ai || !d.review) throw new Error('dialog ' + JSON.stringify(d))
    await closeDialog()
  })
  await step('dialog: other entry points unchanged', async () => {
    mi.calls.length = 0
    mi.fn = (i) => (i.target === 'feature-x' ? infoOf({ source: 'main', remoteSource: 'main', target: 'feature-x', commits: ['Back'], reverse: 0 }) : infoOf({ commits: [], reverse: 3 }))
    await page.keyboard.down('Control')
    await page.keyboard.press('Period')
    await page.keyboard.up('Control')
    await until(() => page.$('.overlay input'), 'command list')
    await page.keyboard.type('Merge request')
    await page.keyboard.press('Enter')
    await until(() => page.$('.mr-dialog') && mi.calls.length >= 2, 'the flipped dialog')
    if ('defaultTarget' in mi.calls[0] || mi.calls[1].target !== 'feature-x' || mi.calls[1].source !== 'main') throw new Error('calls ' + JSON.stringify(mi.calls))
    const r = await route()
    if (r[0] !== 'main' || r[1] !== 'feature-x') throw new Error('route ' + JSON.stringify(r))
    await closeDialog()
  })
  await step('dialog: answer for another repository dropped', async () => {
    let release
    const held = new Promise((res) => (release = res))
    await openFromButton(async () => (await held, infoOf()))
    await until(() => mi.calls.length === 1, 'mr.info asked')
    focusedRepo = repo2
    await refresh()
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'other'), 'the panel moved to the other repository')
    release()
    await sleep(700)
    if ((await page.$('.mr-dialog')) || created.length) throw new Error('a dialog opened for the old repository')
    focusedRepo = repo
    await refresh()
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'app'), 'back on app')
    await rowIs((r) => r.branch === 'feature-x', 'on feature-x again')
  })
  await step('dialog: check again keeps an unknown default', async () => {
    const answer = infoOf({ target: null, targetRef: null, defaultBranch: null, commits: [], reverse: 0, targets: ['trunk'], tools: { cli: 'glab', installed: true, signedIn: false, gitLogin: false, canInstall: false, via: null } })
    await openFromButton(answer)
    await until(() => page.$('.mr-dialog'), 'dialog')
    mi.calls.length = 0
    await page.evaluate(() => [...document.querySelectorAll('.mr-dialog button')].find((b) => /Check again/.test(b.textContent)).click())
    await until(() => mi.calls.length === 1, 'asked again')
    const c = mi.calls[0]
    if (c.defaultTarget !== true || c.target === 'HEAD' || c.target) throw new Error('recheck sent ' + JSON.stringify(c))
    await sleep(300)
    const r = await route()
    if (!/Choose a branch/.test(r[1])) throw new Error('route ' + JSON.stringify(r))
    await closeDialog()
  })
  // ---------- the target field ----------
  const tg = { delays: {}, holds: {}, signed: true }
  const TARGETS = { main: ['Add b'], develop: ['A', 'B'], release: ['R'] }
  const TITLES = { main: 'Add b', develop: 'Feature x', release: 'Rel' }
  const byTarget = async (i) => {
    const name = i.target || 'main'
    if (tg.holds[name]) {
      const h = tg.holds[name]
      delete tg.holds[name]
      await h
    }
    if (tg.delays[name]) await sleep(tg.delays[name])
    const commits = TARGETS[name]
    return infoOf({ target: name, commits, defaults: { title: TITLES[name], body: commits.map((c) => `- ${c}`).join('\n'), draft: false }, reverse: 0, tools: { cli: 'glab', installed: true, signedIn: false, gitLogin: false, canInstall: false, via: tg.signed ? 'git' : null } })
  }
  const field = (sel) => page.$eval(sel, (e) => e.value)
  const listed = () => page.$$eval('.combo-item .combo-value', (e) => e.map((x) => x.textContent))
  const openList = async () => {
    await page.click('.mr-route .combo-caret')
    await until(async () => (await listed()).length > 0, 'the target list')
  }
  const pickTarget = async (name) => {
    await openList()
    await page.evaluate((n) => [...document.querySelectorAll('.combo-item')].find((e) => e.querySelector('.combo-value').textContent === n).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })), name)
  }
  const openTargets = async () => {
    Object.assign(tg, { delays: {}, holds: {}, signed: true })
    await openFromButton(byTarget)
    await until(() => page.$('.mr-dialog .mr-target'), 'the dialog with its target field')
  }
  const dialogPress = (re) => page.evaluate((src) => [...document.querySelectorAll('.mr-dialog button')].find((b) => new RegExp(src).test(b.textContent))?.click(), re.source)
  await step('dialog: target list', async () => {
    await openTargets()
    await openList()
    const l = await listed()
    if (l.join() !== 'main,develop,release') throw new Error('list ' + l.join())
    await page.keyboard.press('Escape')
    await closeDialog()
  })
  await step('dialog: changing the target', async () => {
    await openTargets()
    await pickTarget('develop')
    await until(async () => (await route())[1] === 'develop' && (await field('.mr-title')) === 'Feature x', 'develop with its default title')
    const r = await route()
    if (r[0] !== 'feature-x') throw new Error('route ' + JSON.stringify(r))
    await until(async () => !(await dlg()).create, 'create enabled')
    await dialogPress(/Create now/)
    await until(() => created.length === 1, 'created')
    if (created[0].target !== 'develop') throw new Error('created ' + JSON.stringify(created[0]))
    await closeDialog()
  })
  await step('dialog: edited title survives', async () => {
    await openTargets()
    await page.$eval('.mr-title', (e) => (e.focus(), e.select()))
    await page.keyboard.type('My title')
    await pickTarget('develop')
    await until(async () => (await route())[1] === 'develop' && (await page.$eval('.mr-dialog textarea', (e) => e.value)) === '- A\n- B', 'the untouched description follows the pair')
    if ((await field('.mr-title')) !== 'My title') throw new Error('title became ' + (await field('.mr-title')))
    await page.keyboard.press('Escape')
    await until(() => page.$$eval('.overlay', (o) => o.length >= 2), 'the discard question for the edited title')
    await page.keyboard.press('Escape')
    await closeDialog()
  })
  await step('dialog: no create while the target loads', async () => {
    await openTargets()
    tg.delays.develop = 1000
    await pickTarget('develop')
    await sleep(200)
    const d = await dlg()
    if (!d.create || !d.link) throw new Error('create buttons enabled while loading: ' + JSON.stringify(d))
    await dialogPress(/Create now/)
    await sleep(300)
    if (created.length) throw new Error('created while the target loaded')
    await until(async () => (await route())[1] === 'develop' && !(await dlg()).create, 'enabled after the answer')
    await closeDialog()
  })
  await step('dialog: late target answer ignored', async () => {
    await openTargets()
    let release
    tg.holds.develop = new Promise((res) => (release = res))
    await pickTarget('develop')
    await until(() => mi.calls.some((c) => c.target === 'develop'), 'develop asked')
    await pickTarget('release')
    await until(async () => (await field('.mr-title')) === 'Rel', 'release shown')
    release()
    await sleep(500)
    const r = await route()
    if (r[1] !== 'release' || (await field('.mr-title')) !== 'Rel') throw new Error('late answer replaced the pair: ' + JSON.stringify(r))
    await closeDialog()
  })
  await step('dialog: closes without asking after a target change', async () => {
    await openTargets()
    await pickTarget('develop')
    await until(async () => (await field('.mr-title')) === 'Feature x', 'develop shown')
    await page.keyboard.press('Escape')
    await until(async () => !(await page.$('.mr-dialog')), 'closed without a question')
    await openTargets()
    await page.click('.mr-title')
    await page.keyboard.type('x')
    await page.keyboard.press('Escape')
    await until(() => page.$$eval('.overlay', (o) => o.length >= 2), 'asks about the typed title')
    await page.keyboard.press('Escape')
    await closeDialog()
  })
  await step('dialog: late check-again answer ignored', async () => {
    Object.assign(tg, { delays: {}, holds: {}, signed: false })
    await openFromButton(byTarget)
    await until(() => page.$('.mr-dialog .mr-target'), 'dialog')
    let release
    tg.signed = true
    tg.holds.main = new Promise((res) => (release = res))
    mi.calls.length = 0
    await dialogPress(/Check again/)
    await until(() => mi.calls.length === 1, 'check again asked')
    await pickTarget('develop')
    await until(async () => (await field('.mr-title')) === 'Feature x', 'develop shown')
    release()
    await sleep(500)
    const r = await route()
    if (r[1] !== 'develop') throw new Error('the late answer replaced the pair: ' + JSON.stringify(r))
    created.length = 0
    await until(async () => !(await dlg()).create, 'create enabled after signing in')
    await dialogPress(/Create now/)
    await until(() => created.length === 1, 'created')
    if (created[0].target !== 'develop') throw new Error('created ' + JSON.stringify(created[0]))
    await closeDialog()
  })
  await page.screenshot({ path: path.join(SHOTS, 'side-dialog-target.png') })

  // ---------- the row follows creates, merges, pushes and late answers ----------
  const NONE = { eligible: true, kind: 'gitlab', items: [] }
  const PILL = { eligible: true, kind: 'gitlab', items: [mrItem()] }
  const confirmPress = (text) => until(() => page.evaluate((x) => { const b = [...document.querySelectorAll('.overlay .btn')].find((e) => e.textContent.trim() === x && !e.disabled); return b ? (b.click(), true) : false }, text), 'press ' + text)
  /** `fn` starts something that must end in exactly one more lookup. */
  const oneLookup = async (fn, what) => {
    const before = mr.n
    await fn()
    await until(() => mr.n > before, 'a lookup after ' + what)
    await sleep(1000)
    if (mr.n !== before + 1) throw new Error(`${mr.n - before} lookups after ${what}, not one`)
  }
  await step('row: pill after create', async () => {
    Object.assign(mr, { answer: NONE, delay: 0, fail: false })
    handlers['mr.create'] = async (i) => (created.push(i), (mr.answer = PILL), { created: true, number: 12, url: 'https://gitlab.example.test/a/b/-/merge_requests/12' })
    await openTargets()
    await ask(NONE)
    await rowIs((r) => r.button === 'Create MR', 'the button before')
    await until(async () => !(await dlg()).create, 'create enabled')
    created.length = 0
    await dialogPress(/Create now/)
    await until(() => created.length === 1, 'created')
    await rowIs((r) => r.pill === '!12' && r.button === null, 'the pill after the create')
    await closeDialog()
  })
  await step('row: button after a merge from the sheet', async () => {
    handlers['reviews.detail'] = async (i) => (rec.detail.push(i), detailOf({ merge: { ready: true } }))
    handlers['reviews.act'] = async (i) => (rec.act.push(i), (mr.answer = NONE), { state: 'merged' })
    Object.assign(mr, { answer: PILL })
    await ask(PILL)
    await rowIs((r) => r.pill === '!12', 'the pill')
    reset()
    await page.evaluate(() => document.querySelector('#branchLine .mr-pill').click())
    await until(() => page.$('.sheet .mrw-merge-btn'), 'merge button')
    await page.evaluate(() => document.querySelector('.sheet .mrw-merge-btn').click())
    await confirmPress('Merge')
    await until(() => rec.act.length === 1 && rec.act[0].action === 'merge', 'merged')
    await rowIs((r) => r.button === 'Create MR' && r.pill === null, 'the button after the merge')
    await closeSheets()
  })
  await step('row: late answer ignored', async () => {
    mr.hold = new Promise((res) => (mr.release = res))
    await ask(NONE) // the first lookup: its answer ("none") is held
    await ask(PILL) // the second: answers first
    await rowIs((r) => r.pill === '!12', 'the pill from the newer answer')
    mr.release()
    await sleep(600)
    const r = await row()
    if (r.pill !== '!12' || r.button) throw new Error('the older answer changed the row: ' + JSON.stringify(r))
  })
  await step('row: lookup after push', async () => {
    await oneLookup(async () => {
      await page.evaluate(() => document.querySelector('#toolbar [data-op="push"]').click())
      await until(() => page.evaluate(() => { const b = [...document.querySelectorAll('.menu button')].find((e) => e.textContent.trim() === 'Push'); return b ? (b.click(), true) : false }), 'Push in the menu')
    }, 'the toolbar push')
  })
  await step('row: lookup after a push from the overview', async () => {
    g('commit', '--allow-empty', '-qm', 'Ahead of the remote')
    await page.evaluate(() => document.querySelector('#branchLine .rov-nav-btn').click())
    // tick every repository once the overview has loaded them (the Push command shows with a selection)
    await until(async () => {
      if (await page.$('.rov-push-all')) return page.$eval('.rov-push-all', (b) => !b.disabled)
      await page.evaluate(() => { const c = document.querySelector('.rov-pick-all'); if (c && !c.checked) c.click() })
      return false
    }, 'the overview offers Push')
    await oneLookup(async () => {
      await page.evaluate(() => document.querySelector('.rov-push-all').click())
      await confirmPress('Push')
    }, 'the overview push')
    await page.evaluate(() => document.querySelector('#branchLine .rov-nav-btn').click())
  })
  await step('row: lookup after refresh', async () => {
    await oneLookup(refresh, 'Refresh')
  })
  await step('row: one lookup per push', async () => {
    g('tag', 'v1')
    await page.evaluate(() => [...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('Branches')).click())
    await until(() => page.$$eval('#main .item', (r) => r.some((x) => x.textContent.includes('v1'))), 'the tag is listed')
    await oneLookup(async () => {
      await page.evaluate(() => [...document.querySelectorAll('#main .item')].find((r) => r.textContent.includes('v1')).querySelector('[title="More"]').click())
      await until(() => page.evaluate(() => { const b = [...document.querySelectorAll('.menu button')].find((e) => e.textContent.trim() === 'Push tag'); return b ? (b.click(), true) : false }), 'Push tag in the menu')
    }, 'Push tag')
    await page.evaluate(() => [...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('Changes')).click())
    await until(() => page.$('.commit-box textarea'), 'the commit box')
    await page.type('.commit-box textarea', 'Change f1')
    await oneLookup(async () => {
      await page.click('.commit-box [title="More commit options"]')
      await until(() => page.evaluate(() => { const b = [...document.querySelectorAll('.menu button')].find((e) => e.textContent.trim() === 'Commit & push'); return b ? (b.click(), true) : false }), 'Commit & push in the menu')
      await confirmPress('Stage all & commit').catch(() => {})
    }, 'Commit & push')
  })
  await step('row: plain polls do not ask again', async () => {
    const before = mr.n
    await sleep(9000)
    if (mr.n !== before) throw new Error(`${mr.n - before} lookups from status polls within 5 minutes`)
  })

  // ---------- fixes after review ----------
  const holdCreate = { p: null }
  handlers['mr.create'] = async (i) => (created.push(i), holdCreate.p && (await holdCreate.p), { created: true, number: 12, url: 'https://gitlab.example.test/a/b/-/merge_requests/12' })
  const aiHold = { p: null, calls: 0 }
  handlers['ai.mrDescription'] = async () => (aiHold.calls++, aiHold.p && (await aiHold.p), { title: 'AI title', body: 'AI body' })
  await step('dialog: no second create while creating', async () => {
    await openTargets()
    let release
    holdCreate.p = new Promise((res) => (release = res))
    created.length = 0
    await until(async () => !(await dlg()).create, 'create enabled')
    await dialogPress(/Create now/)
    await until(() => created.length === 1, 'the first create')
    await pickTarget('develop').catch(() => {})
    await dialogPress(/Create now/)
    await dialogPress(/Open link/)
    await sleep(400)
    const d = await dlg()
    d.create = await page.$eval('.mr-form .buttons .btn.primary', (b) => b.disabled)
    const input = await page.$eval('.mr-target', (e) => e.disabled)
    if (created.length !== 1 || !d.create || !d.link || !input) throw new Error('a second create or enabled controls: ' + JSON.stringify({ n: created.length, d, input }))
    release()
    holdCreate.p = null
    await until(() => page.evaluate(() => document.querySelector('.mr-dialog')?.textContent.includes('Merge request created')), 'finished')
    const text = await page.$eval('.mr-dialog', (e) => e.textContent)
    if (!text.includes('feature-x → main')) throw new Error('the result names another pair: ' + text.slice(0, 200))
    await closeDialog()
  })
  await step('dialog: the browser fallback keeps the dialog locked', async () => {
    await openTargets()
    let release
    const calls = []
    const saved = handlers['mr.create']
    handlers['mr.create'] = async (i) => {
      calls.push(i)
      if (calls.length === 1) throw new Error('The saved git login cannot create merge requests.')
      await new Promise((res) => (release = res))
      return { created: false, opened: true }
    }
    try {
      await until(async () => !(await dlg()).create, 'create enabled')
      await dialogPress(/Create now/)
      await until(() => calls.length === 2, 'the web create')
      await sleep(400)
      const locked = await page.evaluate(() => ({ input: document.querySelector('.mr-target').disabled, btns: [...document.querySelectorAll('.mr-form .buttons .btn')].filter((b) => /Create now|Opening/.test(b.textContent)).map((b) => b.disabled) }))
      if (calls.length !== 2 || !calls[1].web || !locked.input || locked.btns.length !== 2 || locked.btns.some((x) => !x)) throw new Error('the dialog unlocked during the web create: ' + JSON.stringify({ n: calls.length, locked }))
    } finally {
      release?.()
      handlers['mr.create'] = saved
    }
    await sleep(300)
    await closeDialog().catch(() => {})
  })
  await step('dialog: choosing the loaded target again cancels the pending one', async () => {
    await openTargets()
    let release
    tg.holds.develop = new Promise((res) => (release = res))
    await pickTarget('develop')
    await until(() => mi.calls.some((c) => c.target === 'develop'), 'develop asked')
    await pickTarget('main')
    await until(async () => (await route())[1] === 'main' && !(await dlg()).create, 'main back, create enabled')
    release()
    await sleep(500)
    const r = await route()
    if (r[1] !== 'main' || (await field('.mr-title')) !== 'Add b') throw new Error('the cancelled answer won: ' + JSON.stringify(r))
    await closeDialog()
  })
  await step('dialog: the target cannot change while the AI writes', async () => {
    await openTargets()
    let release
    aiHold.p = new Promise((res) => (release = res))
    await dialogPress(/Write with AI/)
    await until(() => aiHold.calls >= 1, 'AI asked')
    if (!(await page.$eval('.mr-target', (e) => e.disabled))) throw new Error('the target field is enabled while the AI writes')
    release()
    aiHold.p = null
    await until(async () => (await field('.mr-title')) === 'AI title', 'the AI text is in')
    if (await page.$eval('.mr-target', (e) => e.disabled)) throw new Error('the target field stayed disabled after the AI wrote')
    await closeDialog()
  })
  await step('dialog: a failed create keeps the target locked while the AI writes', async () => {
    await openTargets()
    let release
    aiHold.p = new Promise((res) => (release = res))
    const calls = aiHold.calls
    await dialogPress(/Write with AI/)
    await until(() => aiHold.calls > calls, 'AI asked')
    const saved = handlers['mr.create']
    let failed = 0
    handlers['mr.create'] = async () => { failed++; throw new Error('create refused') }
    await dialogPress(/Create now/)
    await until(() => failed === 1, 'the create failed')
    await sleep(300)
    const enabled = !(await page.$eval('.mr-target', (e) => e.disabled))
    handlers['mr.create'] = saved
    release()
    aiHold.p = null
    if (enabled) throw new Error('the target field is enabled while the AI writes')
    await until(async () => !(await page.$eval('.mr-target', (e) => e.disabled)), 'the target field is back after the AI wrote')
    await closeDialog()
  })
  await step('dialog: the caret opens nothing on a disabled target', async () => {
    await openTargets()
    let release
    holdCreate.p = new Promise((res) => (release = res))
    await until(async () => !(await dlg()).create, 'create enabled')
    await dialogPress(/Create now/)
    await until(async () => (await page.$eval('.mr-target', (e) => e.disabled)) && created.length > 0, 'creating')
    await page.$eval('.mr-route .combo-caret', (e) => e.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })))
    await sleep(200)
    const open = await page.$$eval('.combo-list', (l) => l.filter((e) => !e.hidden).length)
    if (open) throw new Error('a list opened under a disabled field')
    release()
    holdCreate.p = null
    await until(() => page.evaluate(() => document.querySelector('.mr-dialog')?.textContent.includes('Merge request created')), 'finished')
    await closeDialog()
  })
  await step('dialog: Cancel does nothing while creating', async () => {
    await openTargets()
    let release
    holdCreate.p = new Promise((res) => (release = res))
    created.length = 0
    await until(async () => !(await dlg()).create, 'create enabled')
    await dialogPress(/Create now/)
    await until(() => created.length === 1, 'creating')
    await dialogPress(/^Cancel$/)
    await sleep(300)
    const still = !!(await page.$('.mr-dialog'))
    release()
    holdCreate.p = null
    if (!still) throw new Error('Cancel closed the dialog while the create was pending')
    await until(() => page.evaluate(() => document.querySelector('.mr-dialog')?.textContent.includes('Merge request created')), 'finished')
    await closeDialog()
  })
  await step('dialog: Open merge request shows it in the panel', async () => {
    await openTargets()
    created.length = 0
    const before = mr.answer
    mr.answer = PILL // the lookup lists the one just created
    await until(async () => !(await dlg()).create, 'create enabled')
    await dialogPress(/Create now/)
    await until(() => page.evaluate(() => document.querySelector('.mr-dialog')?.textContent.includes('Merge request created')), 'finished')
    await rowIs((r) => r.pill === '!12', 'the row knows it')
    const asked = mr.n
    await dialogPress(/Open merge request/)
    await until(() => page.$eval('.sheet .sheet-title', (e) => e.textContent.startsWith('!12')).catch(() => false), 'its sheet, titled !12')
    if (await page.$('.mr-dialog')) throw new Error('the dialog stayed open')
    if (mr.n !== asked) throw new Error('asked the service again for a merge request the row already lists')
    await closeSheets()
    mr.answer = before
  })
  await step('dialog: Enter on a name picks that name, not a longer match', async () => {
    Object.assign(tg, { delays: {}, holds: {}, signed: true })
    await openFromButton(async (i) => ({ ...(await byTarget(i)), targets: ['main', 'pre-release', 'release'] }))
    await until(() => page.$('.mr-dialog .mr-target'), 'the dialog with its target field')
    mi.calls.length = 0
    await page.$eval('.mr-target', (e) => (e.focus(), e.select()))
    await page.keyboard.type('release')
    await page.keyboard.press('Enter')
    await sleep(300)
    const asked = mi.calls.map((c) => c.target)
    if (!asked.includes('release') || asked.includes('pre-release')) throw new Error('asked for ' + asked.join())
    await closeDialog()
  })
  await step('dialog: a branch tracking another name is not refused', async () => {
    await openFromButton(infoOf({ source: 'main', remoteSource: 'feature-x', target: 'main' }))
    await until(() => page.$('.mr-dialog'), 'the dialog opened')
    await closeDialog()
  })
  await step('dialog: swap follows the target', async () => {
    mi.calls.length = 0
    mi.fn = async (i) => (i.target === 'develop' ? infoOf({ target: 'develop', reverse: 0 }) : infoOf({ reverse: 2 }))
    await page.keyboard.down('Control')
    await page.keyboard.press('Period')
    await page.keyboard.up('Control')
    await until(() => page.$('.overlay input'), 'command list')
    await page.keyboard.type('Merge request')
    await page.keyboard.press('Enter')
    await until(() => page.$('.mr-dialog .mr-route .icon-btn'), 'the dialog')
    if (await page.$eval('.mr-route .icon-btn', (b) => b.disabled)) throw new Error('swap should be on for main')
    await pickTarget('develop')
    await until(() => page.$eval('.mr-route .icon-btn', (b) => b.disabled && /Can't swap/.test(b.title)), 'swap off with its title for develop')
    await closeDialog()
  })
  await step('dialog: the target field is not clipped', async () => {
    await openTargets()
    const bad = await page.$eval('.mr-target', (input) => {
      const r = input.getBoundingClientRect()
      const out = []
      for (let e = input.parentElement; e && !e.classList.contains('mr-dialog'); e = e.parentElement) {
        const cs = getComputedStyle(e)
        if (cs.overflow === 'visible') continue
        const b = e.getBoundingClientRect()
        if (r.top < b.top - 0.5 || r.bottom > b.bottom + 0.5 || r.left < b.left - 0.5 || r.right > b.right + 0.5) out.push(`${e.className}: input ${Math.round(r.height)}px in ${Math.round(b.height)}px`)
      }
      return { out, h: r.height }
    })
    if (bad.out.length || bad.h < 24) throw new Error('clipped: ' + JSON.stringify(bad))
    await page.screenshot({ path: path.join(SHOTS, 'side-dialog-target-field.png') })
    await closeDialog()
  })
  await step('dialog: a typed branch name is chosen', async () => {
    await openTargets()
    await page.$eval('.mr-target', (e) => (e.focus(), e.select()))
    await page.keyboard.type('develop')
    await page.keyboard.press('Enter')
    await until(async () => (await route())[1] === 'develop' && (await field('.mr-title')) === 'Feature x', 'develop chosen on Enter')
    await page.$eval('.mr-target', (e) => (e.focus(), e.select()))
    await page.keyboard.type('release')
    await page.$eval('.mr-title', (e) => e.focus()) // leaving the field
    await until(async () => (await route())[1] === 'release', 'release chosen on blur')
    await page.$eval('.mr-target', (e) => (e.focus(), e.select()))
    await page.keyboard.type('zzz')
    await until(() => page.$$eval('.combo-list .combo-empty', (e) => e.some((x) => x.textContent.includes('No branch by that name'))), 'the no-match text')
    await page.$eval('.mr-title', (e) => e.focus())
    await until(async () => (await route())[1] === 'release', 'unknown text goes back')
    await closeDialog()
  })
  await step('dialog: a backdrop click with the list open leaves nothing behind', async () => {
    await openTargets()
    await openList()
    await page.mouse.click(2, 2)
    await until(async () => !(await page.$('.mr-dialog')), 'dialog closed')
    if (await page.$('body > .combo-list')) throw new Error('the target list stayed on the page')
  })
  await step('branch row: a failed lookup is tried again after 30 seconds', async () => {
    g('switch', '-qc', 'feature-r')
    Object.assign(mr, { answer: { eligible: true, kind: 'gitlab', items: [] }, delay: 0, fail: true })
    await rowIs((r) => r.branch === 'feature-r', 'on feature-r')
    await until(() => mr.n > 0 && mr.lastFail === 'feature-r', 'the first lookup failed')
    const before = mr.n
    mr.fail = false
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await sleep(800)
    if (mr.n !== before) throw new Error('asked again at once')
    await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 31 * 1000 })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await rowIs((r) => r.button === 'Create MR', 'the button after the retry')
    g('switch', '-q', 'feature-x')
    await refresh()
    await rowIs((r) => r.branch === 'feature-x', 'back on feature-x')
  })
  await step('row: the lookup after a merge does not wait for the list', async () => {
    slowReviews = 4000
    handlers['reviews.detail'] = async (i) => (rec.detail.push(i), detailOf({ merge: { ready: true } }))
    handlers['reviews.act'] = async (i) => (rec.act.push(i), (mr.answer = { eligible: true, kind: 'gitlab', items: [] }), { state: 'merged' })
    await ask({ eligible: true, kind: 'gitlab', items: [mrItem()] })
    await rowIs((r) => r.pill === '!12', 'the pill')
    await page.evaluate(() => document.querySelector('#branchLine .mr-pill').click())
    await until(() => page.$('.sheet .mrw-merge-btn'), 'merge button')
    await page.evaluate(() => document.querySelector('.sheet .mrw-merge-btn').click())
    await confirmPress('Merge')
    await until(async () => (await row()).button === 'Create MR', 'the button before the slow list answered', 3000)
    slowReviews = 0
    await closeSheets()
  })

  // ---------- MR / PR tab on the worker's cached answer (Task 6.1) ----------
  const rvItem = (n, over = {}) => ({
    provider: 'gitlab',
    host: 'gitlab.test',
    url: `https://gitlab.test/team/app/-/merge_requests/${n}`,
    number: n,
    projectId: 1,
    title: `Review item ${n}`,
    repo: 'team/app',
    author: 'dev',
    source: `feat-${n}`,
    target: 'main',
    updated: Math.floor(Date.now() / 1000) - 60,
    roles: ['review'],
    ci: 'passed',
    ...over
  })
  const rvAnswer = (items, over = {}) => ({
    items,
    providers: [{ provider: 'gitlab', host: 'gitlab.test', signedIn: true }],
    errors: [],
    repoPath: null,
    repoHost: null,
    cache: { at: Date.now() - 60_000, interval: 180000, failed: false, fromCache: true },
    holds: [],
    ...over
  })
  const clickTab = (label) => page.evaluate((l) => [...document.querySelectorAll('.tab')].find((t) => t.textContent.includes(l))?.click(), label)
  const twoFrames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

  await step('reviews: cached answer is drawn', async () => {
    const items12 = Array.from({ length: 12 }, (_, i) => rvItem(i + 1))
    reviewsOverride = () => rvAnswer(items12, { cache: { at: Date.now(), interval: 180000, failed: false, fromCache: true } })
    await page.evaluate(() => localStorage.clear())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded')
    const out = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          let sawSkeleton = false
          const main = document.querySelector('#main')
          const check = () => {
            if (main.querySelector('.skeleton-list')) sawSkeleton = true
            const rows = document.querySelectorAll('.review-row').length
            const badge = document.querySelector('.badge.tb-reviews')?.textContent.trim()
            if (rows === 12 && badge === '12') {
              obs.disconnect()
              clearTimeout(timer)
              resolve({ elapsed: performance.now() - t0, sawSkeleton, rows, badge })
            }
          }
          const obs = new MutationObserver(check)
          obs.observe(document.body, { childList: true, subtree: true, characterData: true })
          const timer = setTimeout(() => {
            obs.disconnect()
            reject(new Error(`timed out: rows=${document.querySelectorAll('.review-row').length} badge=${document.querySelector('.badge.tb-reviews')?.textContent}`))
          }, 3000)
          const t0 = performance.now()
          ;[...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('MR / PR')).click()
          check()
        })
    )
    if (out.sawSkeleton) throw new Error('loading state was shown before cached rows')
    if (out.elapsed > 300) throw new Error(`took ${Math.round(out.elapsed)}ms (> 300ms)`)
  })

  await step('reviews: nothing cached', async () => {
    let asked = 0
    reviewsOverride = async () => {
      asked++
      await sleep(1000)
      return rvAnswer([rvItem(101, { title: 'Fresh worker row' })], { cache: { at: Date.now(), interval: 180000, failed: false, fromCache: false } })
    }
    await page.evaluate((r) => {
      localStorage.setItem('gitx.tab', JSON.stringify('reviews'))
      localStorage.setItem(
        'gitx.reviewsCache',
        JSON.stringify({
          repo: r,
          at: Date.now(),
          items: [{ provider: 'gitlab', host: 'gitlab.test', url: 'https://gitlab.test/p/q/-/merge_requests/999', number: 999, title: 'STALE LOCALSTORAGE ROW', repo: 'p/q', author: 'old', updated: Date.now() / 1000, roles: ['review'] }],
          providers: [],
          errors: []
        })
      )
    }, repo)
    await page.reload({ waitUntil: 'domcontentloaded' })
    let sawStale = false
    await until(
      async () => {
        const s = await page.evaluate(() => ({
          stale: document.body.textContent.includes('STALE LOCALSTORAGE ROW'),
          skel: !!document.querySelector('#main .skeleton-list')
        }))
        if (s.stale) return (sawStale = true)
        return s.skel
      },
      'loading state while uncached'
    )
    if (sawStale) throw new Error('planted localStorage row was drawn')
    const during = await page.evaluate(() => ({
      key: localStorage.getItem('gitx.reviewsCache'),
      stale: document.body.textContent.includes('STALE LOCALSTORAGE ROW'),
      rows: document.querySelectorAll('.review-row').length
    }))
    if (during.stale || during.rows > 0) throw new Error('rows appeared before answer: ' + JSON.stringify(during))
    if (during.key !== null) throw new Error('gitx.reviewsCache was not removed on load')
    await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Fresh worker row')).catch(() => false), 'worker row arrived')
    if (await page.$('#main .skeleton-list')) throw new Error('loading state remained after answer')
    if (await page.evaluate(() => localStorage.getItem('gitx.reviewsCache') !== null)) throw new Error('gitx.reviewsCache was written back')
    if (asked < 1) throw new Error('reviews.list was not asked')
  })

  await step('reviews: failed refresh', async () => {
    reviewsOverride = () => rvAnswer([rvItem(1)], { cache: { at: Date.now() - 10 * 60_000, interval: 180000, failed: true, fromCache: true } })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('[data-rv-status]', (e) => !!e.querySelector('[role="status"]') && e.textContent.includes('10m')).catch(() => false), 'status shows 10m')
  })

  await step('reviews: current data', async () => {
    reviewsOverride = () => rvAnswer([rvItem(2)], { cache: { at: Date.now() - 60_000, interval: 180000, failed: false, fromCache: true } })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Review item 2')).catch(() => false), 'item 2 drawn')
    const statusText = await page.evaluate(() => document.querySelector('[data-rv-status]')?.textContent.trim() || '')
    if (statusText) throw new Error('expected empty status, got: ' + statusText)
    if (await page.$('.rv-updated')) throw new Error('.rv-updated element still present')
  })

  await step('reviews: old without failure', async () => {
    reviewsOverride = () => rvAnswer([rvItem(3)], { cache: { at: Date.now() - 7 * 60_000, interval: 180000, failed: false, fromCache: true } })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('[data-rv-status]', (e) => e.textContent.includes('7m')).catch(() => false), 'status shows 7m')
  })

  await step('reviews: hold notice', async () => {
    let freshCalls = 0
    reviewsOverride = (input) => {
      if (input?.fresh) freshCalls++
      return rvAnswer([rvItem(4)], {
        cache: { at: Date.now() - 60_000, interval: 180000, failed: false, fromCache: true },
        holds: [{ host: 'gitlab.test', until: Date.now() + 30_000, scope: 'host' }]
      })
    }
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('[data-rv-status]', (e) => e.textContent.includes('gitlab.test') && /\d{1,2}:\d{2}/.test(e.textContent)).catch(() => false), 'hold notice shown')
    await page.evaluate(() => [...document.querySelectorAll('.reviews .history-bar button')].find((b) => b.textContent.includes('Refresh'))?.click())
    await until(() => freshCalls >= 1, 'Refresh sent fresh: true')
    await until(() => page.evaluate(() => ![...document.querySelectorAll('.reviews .history-bar button')].find((b) => b.textContent.includes('Refresh'))?.disabled), 'Refresh button enabled')
    const txt = await page.$eval('[data-rv-status]', (e) => e.textContent)
    if (!txt.includes('gitlab.test') || !/\d{1,2}:\d{2}/.test(txt)) throw new Error('hold notice lost after Refresh: ' + txt)
  })

  await step('reviews: action during a hold', async () => {
    const savedAct = handlers['reviews.act']
    const holdMsg = 'gitlab.test asked Git Control to wait. Requests resume at 10:30.'
    handlers['reviews.act'] = async () => {
      throw new Error(holdMsg)
    }
    try {
      await page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((t) => t.remove()))
      await until(() => page.$('.review-row .rv-approve').then(Boolean), 'Approve button present')
      await page.evaluate(() => document.querySelector('.review-row .rv-approve').click())
      await until(() => page.$$eval('#toasts .toast', (ts, msg) => ts.some((t) => t.textContent.includes(msg)), holdMsg), 'hold message in toast')
    } finally {
      handlers['reviews.act'] = savedAct
    }
  })

  await step('reviews: access revoked', async () => {
    const ghItem = rvItem(11, { provider: 'github', host: 'github.test', url: 'https://github.test/team/app/pull/11', title: 'GitHub host item' })
    const glItem = rvItem(10, { host: 'gitlab.test', title: 'GitLab host item' })
    reviewsOverride = () =>
      rvAnswer([glItem, ghItem], {
        providers: [
          { provider: 'gitlab', host: 'gitlab.test', signedIn: true },
          { provider: 'github', host: 'github.test', signedIn: true }
        ]
      })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$$eval('.review-row', (rs) => rs.length === 2 && rs.some((r) => r.textContent.includes('GitLab host item')) && rs.some((r) => r.textContent.includes('GitHub host item'))), 'both hosts drawn')
    reviewsOverride = () =>
      rvAnswer([ghItem], {
        providers: [
          { provider: 'gitlab', host: 'gitlab.test', signedIn: true },
          { provider: 'github', host: 'github.test', signedIn: true }
        ],
        errors: ['gitlab.test: Sign-in error (HTTP 401)']
      })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$$eval('.reviews .banner', (bs) => bs.some((b) => b.textContent.includes('gitlab.test: Sign-in error (HTTP 401)'))), 'revoked error shown')
    const rows = await page.$$eval('.review-row', (rs) => rs.map((r) => r.textContent))
    if (rows.length !== 1 || !rows[0].includes('GitHub host item') || rows.some((t) => t.includes('GitLab host item'))) throw new Error('wrong rows after revoke: ' + JSON.stringify(rows))
  })

  await step('reviews: changed post', async () => {
    const fixed = rvAnswer([rvItem(20, { title: 'Stable row' })])
    reviewsOverride = () => fixed
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$$eval('.review-row', (rs) => rs.length === 1 && rs[0].textContent.includes('Stable row')), 'stable row drawn')
    const calls = []
    reviewsOverride = (input) => (calls.push(input), fixed)
    await page.evaluate(() => {
      window.__rvList = document.querySelector('.rv-list')
      window.__rvFirst = document.querySelector('.review-row')
      window.__rvMuts = 0
      window.__rvObs = new MutationObserver((ms) => (window.__rvMuts += ms.length))
      window.__rvObs.observe(window.__rvList, { childList: true, subtree: true, attributes: true, characterData: true })
    })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => calls.length >= 1, 'reviews.list asked once')
    await twoFrames()
    const rvCheck = await page.evaluate(() => ({
      muts: (window.__rvObs.disconnect(), window.__rvMuts),
      connected: Boolean(window.__rvList?.isConnected && window.__rvFirst?.isConnected),
      sameList: document.querySelector('.rv-list') === window.__rvList,
      sameFirst: document.querySelector('.review-row') === window.__rvFirst
    }))
    if (calls.length !== 1) throw new Error(`expected 1 request, got ${calls.length}`)
    if (calls[0]?.fresh) throw new Error('reviews.changed sent fresh: true')
    if (!rvCheck.connected || !rvCheck.sameList || !rvCheck.sameFirst) throw new Error('identical answer replaced the reviews list node: ' + JSON.stringify(rvCheck))
    if (rvCheck.muts !== 0) throw new Error(`identical answer caused ${rvCheck.muts} list mutations`)
    // Changed items redraw
    reviewsOverride = () => rvAnswer([rvItem(20), rvItem(21), rvItem(22)])
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$$eval('.review-row', (rs) => rs.length === 3), '3 rows after change')
    // Another tab in front: badge still follows
    await clickTab('Changes')
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes tab')
    calls.length = 0
    reviewsOverride = (input) => (calls.push(input), rvAnswer([rvItem(30), rvItem(31), rvItem(32), rvItem(33), rvItem(34)]))
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('.badge.tb-reviews', (b) => b.textContent.trim() === '5').catch(() => false), 'badge updated to 5 while on Changes')
    if (calls.length !== 1 || calls[0]?.fresh) throw new Error('bad background request: ' + JSON.stringify(calls))
  })

  await step('reviews: no fresh from timers', async () => {
    await clickTab('MR / PR')
    await until(() => page.$('.reviews .rv-list').then(Boolean), 'on MR / PR tab')
    const calls = []
    let settle = null
    reviewsOverride = (input) => {
      calls.push(input)
      const out = rvAnswer([rvItem(40)], { cache: { at: Date.now() - 60_000, interval: 180000, failed: false, fromCache: true } })
      settle?.()
      return out
    }
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => calls.length >= 1, 'synced once')
    await twoFrames()
    calls.length = 0
    await page.evaluate(() => {
      window.__savedDateNow = Date.now
      window.__nowOffset = 0
      Date.now = () => window.__savedDateNow() + window.__nowOffset
    })
    try {
      for (let m = 1; m <= 10; m++) {
        const before = calls.length
        const waited = new Promise((r) => (settle = r))
        await page.evaluate(() => {
          window.__nowOffset += 60_000
          window.__gitxTick()
        })
        if (calls.length > before) await waited
        await twoFrames()
      }
    } finally {
      settle = null
      await page.evaluate(() => {
        if (window.__savedDateNow) Date.now = window.__savedDateNow
      })
    }
    if (calls.some((c) => c?.fresh)) throw new Error('timer sent fresh: ' + JSON.stringify(calls))
    if (calls.length === 0 || calls.length > 4) throw new Error(`expected 1..4 requests in 10m, got ${calls.length}`)
  })

  await step('reviews: age moves without a redraw', async () => {
    const tenMinAgo = Date.now() - 10 * 60_000
    const aged = rvAnswer([rvItem(50, { title: 'Aged row' })], { cache: { at: tenMinAgo, interval: 180000, failed: true, fromCache: true } })
    reviewsOverride = () => aged
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('[data-rv-status]', (e) => e.textContent.includes('10m')).catch(() => false), 'age shows 10m')
    await page.evaluate(() => {
      window.__rvList = document.querySelector('.rv-list')
      window.__rvFirst = document.querySelector('.review-row')
      window.__rvMuts = 0
      window.__rvObs = new MutationObserver((ms) => (window.__rvMuts += ms.length))
      window.__rvObs.observe(window.__rvList, { childList: true, subtree: true, attributes: true, characterData: true })
      window.__savedDateNow = Date.now
      Date.now = () => window.__savedDateNow() + 3 * 60_000
      window.__gitxTick()
    })
    try {
      await until(() => page.$eval('[data-rv-status]', (e) => e.textContent.includes('13m')).catch(() => false), 'age moved to 13m')
      await twoFrames()
      const ageCheck = await page.evaluate(() => ({
        muts: (window.__rvObs.disconnect(), window.__rvMuts),
        connected: Boolean(window.__rvList?.isConnected && window.__rvFirst?.isConnected),
        sameList: document.querySelector('.rv-list') === window.__rvList,
        sameFirst: document.querySelector('.review-row') === window.__rvFirst
      }))
      if (!ageCheck.connected || !ageCheck.sameList || !ageCheck.sameFirst) throw new Error('age tick replaced the reviews list node: ' + JSON.stringify(ageCheck))
      if (ageCheck.muts !== 0) throw new Error(`age tick caused ${ageCheck.muts} list mutations`)
    } finally {
      await page.evaluate(() => {
        window.__rvObs?.disconnect()
        if (window.__savedDateNow) Date.now = window.__savedDateNow
      })
    }
  })

  await step('reviews: empty inbox', async () => {
    reviewsOverride = () => rvAnswer([], { cache: { at: Date.now(), interval: 180000, failed: false, fromCache: true } })
    await page.evaluate(() => localStorage.clear())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded')
    const out = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          let sawSkeleton = false
          const main = document.querySelector('#main')
          const check = () => {
            if (main.querySelector('.skeleton-list')) sawSkeleton = true
            if (document.querySelector('.reviews .empty')) {
              obs.disconnect()
              clearTimeout(timer)
              resolve({ sawSkeleton, rows: document.querySelectorAll('.review-row').length })
            }
          }
          const obs = new MutationObserver(check)
          obs.observe(document.body, { childList: true, subtree: true })
          const timer = setTimeout(() => {
            obs.disconnect()
            reject(new Error('timed out waiting for empty state'))
          }, 3000)
          ;[...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('MR / PR')).click()
          check()
        })
    )
    if (out.sawSkeleton) throw new Error('loading state shown for cached empty inbox')
    if (out.rows !== 0) throw new Error(`expected 0 rows, got ${out.rows}`)
  })

  await step('reviews: age during a hold', async () => {
    reviewsOverride = () =>
      rvAnswer([rvItem(60)], {
        cache: { at: Date.now() - 60_000, interval: 180000, failed: false, fromCache: true },
        holds: [{ host: 'gitlab.test', until: Date.now() + 60_000, scope: 'host' }]
      })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('[data-rv-status]', (e) => e.textContent.includes('gitlab.test') && e.textContent.includes('1m')).catch(() => false), 'age shown beside hold notice')
  })

  await step('reviews: old reply', async () => {
    let req = 0
    let releaseOld = null
    const oldGate = new Promise((r) => (releaseOld = r))
    let oldReturned = false
    reviewsOverride = async () => {
      const n = ++req
      if (n === 1) {
        await oldGate
        oldReturned = true
        return rvAnswer([rvItem(71, { title: 'OLDER REPLY ROW' })])
      }
      return rvAnswer([rvItem(72, { title: 'NEWER REPLY ROW' })])
    }
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => req >= 1, 'first request sent')
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$$eval('.review-row', (rs) => rs.length === 1 && rs[0].textContent.includes('NEWER REPLY ROW')), 'newer reply drawn')
    releaseOld()
    await until(() => oldReturned, 'older reply returned')
    await twoFrames()
    const texts = await page.$$eval('.review-row', (rs) => rs.map((r) => r.textContent))
    if (texts.length !== 1 || !texts[0].includes('NEWER REPLY ROW') || texts.some((t) => t.includes('OLDER REPLY ROW'))) throw new Error('older reply overwrote newer: ' + JSON.stringify(texts))
  })
  reviewsOverride = null

  // ---------- Pipelines tab on the worker's cached answer (Task 6.2) ----------
  const pipeItem = (n, over = {}) => ({
    id: n,
    name: `#${n}`,
    state: 'passed',
    branch: 'main',
    sha: `abc${String(n).padStart(5, '0')}`,
    title: over.title ?? `Pipeline commit ${n}`,
    commitTitle: over.commitTitle ?? over.title ?? `Pipeline commit ${n}`,
    event: 'push',
    at: Math.floor(Date.now() / 1000) - 60,
    finished: Math.floor(Date.now() / 1000) - 30,
    duration: 30,
    by: 'dev',
    byName: 'Dev',
    stages: [{ name: 'test', state: 'passed', jobs: 1 }],
    url: `https://gitlab.test/team/app/-/pipelines/${n}`,
    ...over
  })
  const pipeAnswer = (items, over = {}) => ({
    kind: 'gitlab',
    host: 'gitlab.test',
    branch: null,
    web: 'https://gitlab.test/team/app/-/pipelines',
    items,
    cache: { at: Date.now() - 60_000, interval: null, failed: false, fromCache: true },
    holds: [],
    ...over
  })

  await step('pipelines: cached answer is drawn', async () => {
    const items50 = Array.from({ length: 50 }, (_, i) => pipeItem(500 - i))
    pipelinesOverride = () => pipeAnswer(items50, { cache: { at: Date.now(), interval: null, failed: false, fromCache: true } })
    pipeWatchOverride = () => ({ ok: true, at: null })
    await page.evaluate(() => localStorage.clear())
    await page.reload({ waitUntil: 'domcontentloaded' })
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded')
    const out = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          let sawSkeleton = false
          const main = document.querySelector('#main')
          const check = () => {
            if (main.querySelector('.skeleton-list')) sawSkeleton = true
            const rows = document.querySelectorAll('.pipe-row').length
            if (rows === 50) {
              obs.disconnect()
              clearTimeout(timer)
              resolve({ elapsed: performance.now() - t0, sawSkeleton, rows })
            }
          }
          const obs = new MutationObserver(check)
          obs.observe(document.body, { childList: true, subtree: true })
          const timer = setTimeout(() => {
            obs.disconnect()
            reject(new Error(`timed out: rows=${document.querySelectorAll('.pipe-row').length}`))
          }, 3000)
          const t0 = performance.now()
          ;[...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('Pipelines')).click()
          check()
        })
    )
    if (out.sawSkeleton) throw new Error('loading state was shown before cached pipeline rows')
    if (out.elapsed > 300) throw new Error(`took ${Math.round(out.elapsed)}ms (> 300ms)`)
  })

  await step('pipelines: watch reports', async () => {
    const watchCalls = []
    pipeWatchOverride = (input) => (watchCalls.push(input), { ok: true, at: null })
    await clickTab('Changes')
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
    watchCalls.length = 0
    await clickTab('Pipelines')
    await until(() => watchCalls.some((c) => c.visible === true && c.repo === repo && typeof c.id === 'string' && c.id.length > 0), 'watch visible true on open')
    const sid = watchCalls.find((c) => c.visible === true).id
    await clickTab('Changes')
    await until(() => watchCalls.some((c) => c.visible === false && c.repo === repo && c.id === sid), 'watch visible false on tab switch')
    watchCalls.length = 0
    await clickTab('Pipelines')
    await until(() => watchCalls.some((c) => c.visible === true && c.repo === repo && c.id === sid), 'watch visible true on reopen')
    try {
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await until(() => watchCalls.some((c) => c.visible === false && c.repo === repo && c.id === sid), 'watch visible false on hidden')
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await until(() => watchCalls.filter((c) => c.visible === true && c.repo === repo && c.id === sid).length >= 2, 'watch visible true on visible')
    } finally {
      await page.evaluate(() => {
        delete document.visibilityState
        document.dispatchEvent(new Event('visibilitychange'))
      })
    }
  })

  await step('pipelines: changed post', async () => {
    const calls = []
    pipelinesOverride = (input) => (calls.push(input), pipeAnswer([pipeItem(101, { state: 'running', title: 'Run 101' })], { cache: { at: Date.now() - 5000, interval: 15000, failed: false, fromCache: true } }))
    pipeWatchOverride = () => ({ ok: true, at: null })
    await clickTab('Changes')
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
    await clickTab('Pipelines')
    await until(() => page.$('.pipe-row.pr-running').then(Boolean), 'running row drawn')
    calls.length = 0
    pipelinesOverride = (input) => (calls.push(input), pipeAnswer([pipeItem(101, { state: 'passed', title: 'Run 101' })]))
    await page.evaluate((other) => window.__post('pipelines.changed', { repo: other }), repo2)
    await twoFrames()
    if (calls.length !== 0) throw new Error('pipelines.changed for another repo triggered a request: ' + JSON.stringify(calls))
    if (!(await page.$('.pipe-row.pr-running'))) throw new Error('row changed on post for another repo')
    await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
    await until(() => calls.length >= 1 && page.$('.pipe-row.pr-passed').then(Boolean), 'row updated to passed')
    if (calls[0]?.args?.fresh) throw new Error('pipelines.changed sent fresh: true')
  })

  await step('pipelines: no redraw when unchanged', async () => {
    const items50 = Array.from({ length: 50 }, (_, i) => pipeItem(700 - i))
    const fixed = pipeAnswer(items50)
    pipelinesOverride = () => fixed
    await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
    await until(() => page.$$eval('.pipe-row', (rs) => rs.length === 50), '50 rows drawn')
    const scrollBefore = await page.evaluate(() => {
      const m = document.querySelector('#main')
      m.scrollTop = 240
      return m.scrollTop
    })
    if (scrollBefore < 100) throw new Error('list did not scroll: ' + scrollBefore)
    let asked = 0
    pipelinesOverride = () => (asked++, fixed)
    await page.evaluate(() => {
      window.__plList = document.querySelector('.pipe-list')
      window.__plFirst = document.querySelector('.pipe-row')
      window.__plMuts = 0
      window.__plObs = new MutationObserver((ms) => (window.__plMuts += ms.length))
      window.__plObs.observe(window.__plList, { childList: true, subtree: true, attributes: true, characterData: true })
    })
    await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
    await until(() => asked >= 1, 'pipelines asked once')
    await twoFrames()
    const res = await page.evaluate(() => ({
      muts: (window.__plObs.disconnect(), window.__plMuts),
      connected: Boolean(window.__plList?.isConnected && window.__plFirst?.isConnected),
      sameList: document.querySelector('.pipe-list') === window.__plList,
      sameFirst: document.querySelector('.pipe-row') === window.__plFirst,
      scroll: document.querySelector('#main').scrollTop
    }))
    if (!res.connected || !res.sameList || !res.sameFirst) throw new Error('identical answer replaced the pipe-list node: ' + JSON.stringify(res))
    if (res.muts !== 0) throw new Error(`identical answer caused ${res.muts} list mutations`)
    if (res.scroll !== scrollBefore) throw new Error(`scroll moved from ${scrollBefore} to ${res.scroll}`)
  })

  await step('pipelines: refresh', async () => {
    const calls = []
    pipelinesOverride = (input) => (calls.push(input), pipeAnswer([pipeItem(201, { title: 'Refreshed 201' })]))
    await page.evaluate(() => document.querySelector('.pipes-refresh')?.click())
    await until(() => calls.length >= 1, 'Refresh sent pipelines request')
    if (calls[0]?.args?.fresh !== true) throw new Error('Refresh did not send fresh: true: ' + JSON.stringify(calls[0]))
    await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Refreshed 201')).catch(() => false), 'refreshed row shown')
  })

  await step('pipelines: age and hold', async () => {
    // (c) failed refresh -> 10m in [data-pl-status]
    pipelinesOverride = () => pipeAnswer([pipeItem(210)], { cache: { at: Date.now() - 10 * 60_000, interval: 15000, failed: true, fromCache: true } })
    await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
    await until(() => page.$eval('[data-pl-status]', (e) => !!e.querySelector('[role="status"]') && e.textContent.includes('10m')).catch(() => false), 'pl status shows 10m')
    // (d) current data -> [data-pl-status] empty
    pipelinesOverride = () => pipeAnswer([pipeItem(211)], { cache: { at: Date.now() - 60_000, interval: null, failed: false, fromCache: true } })
    await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
    await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Pipeline commit 211')).catch(() => false), 'item 211 drawn')
    const emptyText = await page.evaluate(() => document.querySelector('[data-pl-status]')?.textContent.trim() || '')
    if (emptyText) throw new Error('expected empty [data-pl-status], got: ' + emptyText)
    // (f) hold notice -> host + time, survives Refresh
    let freshCalls = 0
    pipelinesOverride = (input) => {
      if (input?.args?.fresh) freshCalls++
      return pipeAnswer([pipeItem(212)], {
        cache: { at: Date.now() - 60_000, interval: 15000, failed: false, fromCache: true },
        holds: [{ host: 'gitlab.test', until: Date.now() + 30_000, scope: 'host' }]
      })
    }
    await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
    await until(() => page.$eval('[data-pl-status]', (e) => e.textContent.includes('gitlab.test') && /\d{1,2}:\d{2}/.test(e.textContent)).catch(() => false), 'pl hold notice shown')
    await page.evaluate(() => document.querySelector('.pipes-refresh')?.click())
    await until(() => freshCalls >= 1, 'pl Refresh sent fresh: true')
    await until(() => page.$eval('.pipes-refresh', (b) => !b.disabled).catch(() => false), 'pl Refresh re-enabled')
    const txt = await page.$eval('[data-pl-status]', (e) => e.textContent)
    if (!txt.includes('gitlab.test') || !/\d{1,2}:\d{2}/.test(txt)) throw new Error('pl hold notice lost after Refresh: ' + txt)
  })

  await step('pipelines: no own timer', async () => {
    const runAt = Date.now() - 1000
    let asked = 0
    pipelinesOverride = () => (asked++, pipeAnswer([pipeItem(301, { state: 'running', title: 'Running 301' })], { cache: { at: runAt, interval: 15000, failed: false, fromCache: true } }))
    pipeWatchOverride = () => ({ ok: true, at: runAt })
    await page.evaluate(() => {
      window.__origSetTimeout = window.setTimeout
      window.__origClearTimeout = window.clearTimeout
      window.__origDateNow = Date.now
      window.__capturedTimers = []
      window.setTimeout = (fn, ms, ...a) => {
        const id = window.__origSetTimeout(fn, ms, ...a)
        if (typeof fn === 'function' && ms >= 1000) window.__capturedTimers.push({ id, fn: () => fn(...a), ms, cleared: false })
        return id
      }
      window.clearTimeout = (id) => {
        for (const t of window.__capturedTimers) if (t.id === id) t.cleared = true
        return window.__origClearTimeout(id)
      }
    })
    try {
      await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
      await until(() => page.$('.pipe-row.pr-running').then(Boolean), 'running 301 drawn')
      await twoFrames()
      asked = 0
      await page.evaluate(() => {
        Date.now = () => window.__origDateNow() + 20_000
        for (const t of [...window.__capturedTimers]) {
          if (!t.cleared && t.ms <= 20_000) {
            t.cleared = true
            window.__origClearTimeout(t.id)
            t.fn()
          }
        }
        for (const it of [...(window.__allIntervals || [])]) {
          if (!it.cleared && it.ms > 0 && it.ms <= 20_000) {
            it.fn()
          }
        }
      })
      await twoFrames()
      if (asked !== 0) throw new Error(`panel timer triggered ${asked} pipelines request(s) in 20 patched seconds`)
    } finally {
      await page.evaluate(() => {
        if (window.__origSetTimeout) window.setTimeout = window.__origSetTimeout
        if (window.__origClearTimeout) window.clearTimeout = window.__origClearTimeout
        if (window.__origDateNow) Date.now = window.__origDateNow
      })
    }
  })

  await step('pipelines: sign-in error', async () => {
    const errMsg = 'Sign-in error for gitlab.test (HTTP 401)'
    pipelinesOverride = () => pipeAnswer([pipeItem(401, { title: 'Before sign-in error' })])
    await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
    await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Before sign-in error')).catch(() => false), 'row before error')
    pipelinesOverride = () => {
      throw new Error(errMsg)
    }
    await page.evaluate(() => document.querySelector('.pipes-refresh')?.click())
    await until(() => page.$eval('.pipes-tab .empty', (e, m) => e.textContent.includes(m), errMsg).catch(() => false), 'sign-in error shown')
    const rows = await page.$$('.pipe-row')
    if (rows.length !== 0) throw new Error(`expected 0 rows after sign-in error, got ${rows.length}`)
  })

  await step('pipelines: repository switch', async () => {
    pipelinesOverride = () => pipeAnswer([pipeItem(501, { title: 'Switch row' })])
    const watchCalls = []
    pipeWatchOverride = (input) => (watchCalls.push(input), { ok: true, at: null })
    await page.evaluate(() => {
      for (const k of Object.keys(localStorage)) if (k.startsWith('gitx.view.')) localStorage.removeItem(k)
      document.querySelector('.pipes-tab .empty button')?.click()
    })
    await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Switch row')).catch(() => false), 'recovered on app')
    watchCalls.length = 0
    focusedRepo = repo2
    await refresh()
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'other').catch(() => false), 'switched to other')
    await until(() => watchCalls.some((c) => c.repo === repo && c.visible === false) && watchCalls.some((c) => c.repo === repo2 && c.visible === true), 'watch false for old repo and true for new repo')
    focusedRepo = repo
    await refresh()
    await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'switched back to app')
  })

  await step('pipelines: no post', async () => {
    const t1 = 1_700_000_000_000
    const t2 = 1_700_000_020_000
    let asked = 0
    let lastArgs = null
    pipelinesOverride = (input) => {
      asked++
      lastArgs = input?.args
      return pipeAnswer([pipeItem(601, { state: 'running', title: 'Before watch tick' })], { cache: { at: t1, interval: 15000, failed: false, fromCache: true } })
    }
    pipeWatchOverride = () => ({ ok: true, at: t1 })
    await page.evaluate(() => {
      window.__origSetInterval = window.setInterval
      window.__origClearInterval = window.clearInterval
      window.__watchIntervals = []
      window.setInterval = (fn, ms, ...a) => {
        const id = window.__origSetInterval(fn, ms, ...a)
        if (typeof fn === 'function' && ms === 10000) window.__watchIntervals.push({ id, fn: () => fn(...a), cleared: false })
        return id
      }
      window.clearInterval = (id) => {
        for (const it of window.__watchIntervals) if (it.id === id) it.cleared = true
        return window.__origClearInterval(id)
      }
    })
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Before watch tick')).catch(() => false), 'initial row shown')
      asked = 0
      lastArgs = null
      pipelinesOverride = (input) => {
        asked++
        lastArgs = input?.args
        return pipeAnswer([pipeItem(601, { state: 'passed', title: 'After watch tick' })], { cache: { at: t2, interval: null, failed: false, fromCache: true } })
      }
      pipeWatchOverride = () => ({ ok: true, at: t2 })
      const fired = await page.evaluate(() => {
        const active = window.__watchIntervals.filter((x) => !x.cleared)
        for (const x of active) x.fn()
        return active.length
      })
      if (!fired) throw new Error('no 10-second pipelines.watch heartbeat interval registered')
      await until(() => asked >= 1 && page.$eval('.pipes-tab', (e) => e.textContent.includes('After watch tick')).catch(() => false), 'list updated from watch at')
      if (lastArgs?.fresh) throw new Error('watch-triggered reload sent fresh: true')
    } finally {
      await page.evaluate(() => {
        if (window.__origSetInterval) window.setInterval = window.__origSetInterval
        if (window.__origClearInterval) window.clearInterval = window.__origClearInterval
      })
    }
  })

  await step('pipelines: cache.cleared shows loading and asks fresh', async () => {
    let release
    const gate = new Promise((r) => (release = r))
    const calls = []
    pipelinesOverride = async (input) => {
      calls.push(input)
      await gate
      return pipeAnswer([pipeItem(699, { title: 'After cache clear' })], { cache: { at: Date.now(), interval: null, failed: false, fromCache: false } })
    }
    pipeWatchOverride = () => ({ ok: true, at: null })
    await page.evaluate(() => window.__post('cache.cleared', {}))
    await until(() => page.$('#main .skeleton-list').then(Boolean), 'loading state shown after cache.cleared')
    await until(() => calls.length >= 1, 'pipelines asked after cache.cleared')
    if (calls[0]?.args?.fresh !== true) throw new Error('cache.cleared did not send fresh: true: ' + JSON.stringify(calls[0]))
    if (calls.length !== 1) throw new Error(`expected 1 request after cache.cleared, got ${calls.length}`)
    release()
    await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('After cache clear')).catch(() => false), 'fresh row shown after clear')
    if (await page.$('#main .skeleton-list')) throw new Error('loading state remained after fresh answer')
  })
  pipelinesOverride = null
  pipeWatchOverride = null

  // ---------- Fix round 1, part A (A1..A9) ----------
  await step('A1a pipelines: changed post while away drops cached rows', async () => {
    pipelinesOverride = () => pipeAnswer([pipeItem(801, { title: 'Secret row 801' })])
    pipeWatchOverride = () => ({ ok: true, at: null })
    await clickTab('Changes')
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
    await clickTab('Pipelines')
    await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Secret row 801')).catch(() => false), 'row 801 drawn')
    await clickTab('Changes')
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'back on Changes')
    await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
    await twoFrames()
    let onEntered
    const entered = new Promise((r) => (onEntered = r))
    let release
    const gate = new Promise((r) => (release = r))
    pipelinesOverride = async () => {
      onEntered()
      await gate
      throw new Error('Sign-in error after revoke (HTTP 401)')
    }
    await clickTab('Pipelines')
    await entered
    await twoFrames()
    const whileInFlight = await page.evaluate(() => ({
      hasOld: document.querySelector('#main')?.textContent.includes('Secret row 801') || false,
      rows: document.querySelectorAll('#main .pipe-row').length
    }))
    release()
    if (whileInFlight.hasOld || whileInFlight.rows > 0) throw new Error('stale rows drawn while refusal in flight: ' + JSON.stringify(whileInFlight))
    await until(() => page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('Sign-in error after revoke (HTTP 401)')).catch(() => false), 'revocation error drawn')
  })

  await step('A1b pipelines: watch at going from known time to null invalidates once', async () => {
    const t1 = 1_700_000_010_000
    const t2 = 1_700_000_020_000
    await page.evaluate(() => {
      window.__origSetInterval = window.setInterval
      window.__origClearInterval = window.clearInterval
      window.__watchIntervals = []
      window.setInterval = (fn, ms, ...a) => {
        const id = window.__origSetInterval(fn, ms, ...a)
        if (typeof fn === 'function' && ms === 10000) window.__watchIntervals.push({ id, fn: () => fn(...a), cleared: false })
        return id
      }
      window.clearInterval = (id) => {
        for (const it of window.__watchIntervals) if (it.id === id) it.cleared = true
        return window.__origClearInterval(id)
      }
    })
    try {
      let watchHits = 0
      pipelinesOverride = () => pipeAnswer([pipeItem(802, { title: 'Watch row 802' })], { cache: { at: t1, interval: 15000, failed: false, fromCache: true } })
      pipeWatchOverride = () => (watchHits++, { ok: true, at: t1 })
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      watchHits = 0
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Watch row 802')).catch(() => false), 'row 802 drawn')
      await until(() => watchHits >= 1, 'watch received t1')
      const fireHeartbeat = () =>
        page.evaluate(() => {
          const active = window.__watchIntervals.filter((x) => !x.cleared)
          for (const x of active) x.fn()
          return active.length
        })
      // First transition t1 -> null when rows still return (verifies no repeat on next null ping)
      let asks = 0
      let nullPings = 0
      pipelinesOverride = () => (asks++, pipeAnswer([pipeItem(802, { title: 'Watch row 802 updated' })], { cache: { at: t2, interval: 15000, failed: false, fromCache: true } }))
      pipeWatchOverride = () => (nullPings++, { ok: true, at: null })
      if (!(await fireHeartbeat())) throw new Error('no watch interval')
      await until(() => asks >= 1 && page.$eval('.pipes-tab', (e) => e.textContent.includes('Watch row 802 updated')).catch(() => false), 't1 -> null triggered one reload', 2000)
      await fireHeartbeat()
      await until(() => nullPings >= 2, 'second null ping completed')
      await twoFrames()
      if (asks !== 1) throw new Error(`expected 1 reload across repeated null pings, got ${asks}`)
      // Next: watch reports known t2, then null on 401 -> error drawn and rows removed once
      let t2Pings = 0
      pipeWatchOverride = () => (t2Pings++, { ok: true, at: t2 })
      await fireHeartbeat()
      await until(() => t2Pings >= 1, 'watch received t2')
      asks = 0
      nullPings = 0
      pipelinesOverride = () => {
        asks++
        throw new Error('Watch 401 error')
      }
      pipeWatchOverride = () => (nullPings++, { ok: true, at: null })
      await fireHeartbeat()
      await until(() => asks >= 1 && page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('Watch 401 error')).catch(() => false), '401 error drawn after t2 -> null', 2000)
      if ((await page.$$('.pipe-row')).length !== 0) throw new Error('rows remained after watch 401')
      await fireHeartbeat()
      await until(() => nullPings >= 2, 'extra null ping after 401')
      await twoFrames()
      if (asks !== 1) throw new Error(`expected 1 request after 401 null pings, got ${asks}`)
    } finally {
      await page.evaluate(() => {
        if (window.__origSetInterval) window.setInterval = window.__origSetInterval
        if (window.__origClearInterval) window.clearInterval = window.__origClearInterval
      })
    }
  })

  await step('A1c pipelines: sign-in error is drawn immediately under an open sheet', async () => {
    const item = pipeItem(803, { title: 'Under sheet row 803' })
    pipelinesOverride = () => pipeAnswer([item])
    pipeWatchOverride = () => ({ ok: true, at: null })
    await clickTab('Changes')
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
    await clickTab('Pipelines')
    await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Under sheet row 803')).catch(() => false), 'row 803 drawn')
    await page.evaluate(() => document.querySelector('.pipe-row')?.click())
    await until(() => page.$('.sheet').then(Boolean), 'details sheet opened')
    try {
      pipelinesOverride = (input) => {
        if (input?.args?.all) throw new Error('Sign-in error under sheet (HTTP 401)')
        return pipeAnswer([item])
      }
      await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
      await until(() => page.$eval('#main .pipes-tab .empty', (e) => e.textContent.includes('Sign-in error under sheet (HTTP 401)')).catch(() => false), 'error drawn while sheet is open', 2000)
      if (!(await page.$('.sheet'))) throw new Error('sheet unexpectedly closed')
      if ((await page.$$('#main .pipe-row')).length !== 0) throw new Error('stale rows still under open sheet')
    } finally {
      await page.evaluate(() => document.querySelector('.sheet .sheet-close')?.click())
      await until(() => page.$('.sheet').then((s) => !s), 'sheet closed').catch(() => {})
    }
  })

  await step('A2 pipelines: updates and Clear cache under a sheet draw when closed', async () => {
    const t1 = 1_700_000_030_000
    const t2 = 1_700_000_040_000
    const running = pipeItem(804, { state: 'running', title: 'Sheet run 804' })
    const passed = pipeItem(804, { state: 'passed', title: 'Sheet run 804' })
    pipelinesOverride = () => pipeAnswer([running], { cache: { at: t1, interval: 15000, failed: false, fromCache: true } })
    pipeWatchOverride = () => ({ ok: true, at: t1 })
    await clickTab('Changes')
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
    await clickTab('Pipelines')
    await until(() => page.$('.pipe-row.pr-running').then(Boolean), 'running row drawn')
    await page.evaluate(() => document.querySelector('.pipe-row')?.click())
    await until(() => page.$('.sheet').then(Boolean), 'sheet opened')
    let gotPassed = 0
    pipelinesOverride = (input) => {
      if (input?.args?.all) gotPassed++
      return pipeAnswer([passed], { cache: { at: t2, interval: null, failed: false, fromCache: true } })
    }
    await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
    await until(() => gotPassed >= 1, 'passed answer received while sheet open')
    await twoFrames()
    await page.evaluate(() => document.querySelector('.sheet .sheet-close')?.click())
    await until(() => page.$('.sheet').then((s) => !s), 'sheet closed')
    await until(() => page.$('.pipe-row.pr-passed').then(Boolean), 'passed row drawn after sheet closes', 2000)
    // Clear cache under a sheet
    await page.evaluate(() => document.querySelector('.pipe-row')?.click())
    await until(() => page.$('.sheet').then(Boolean), 'sheet reopened')
    let gotClear = 0
    pipelinesOverride = (input) => {
      if (input?.args?.all) gotClear++
      return pipeAnswer([pipeItem(805, { title: 'Cleared under sheet 805' })], { cache: { at: Date.now(), interval: null, failed: false, fromCache: false } })
    }
    await page.evaluate(() => window.__post('cache.cleared', {}))
    await until(() => gotClear >= 1, 'fresh list arrived while sheet open')
    await twoFrames()
    await page.evaluate(() => document.querySelector('.sheet .sheet-close')?.click())
    await until(() => page.$('.sheet').then((s) => !s), 'sheet closed after clear')
    await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Cleared under sheet 805')).catch(() => false), 'cleared list drawn after sheet closes', 2000)
    if (await page.$('#main .skeleton-list')) throw new Error('skeleton remained after closing sheet')
  })

  await step('A3 pipelines: overlapping renders share one list request and do not stick on loading state', async () => {
    pipelinesOverride = () => pipeAnswer([pipeItem(806, { title: 'Dummy' })])
    await clickTab('Changes')
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
    await page.evaluate(() => window.__post('cache.cleared', {}))
    await twoFrames()
    let asks = 0
    let onEntered
    const entered = new Promise((r) => (onEntered = r))
    let release
    const gate = new Promise((r) => (release = r))
    try {
      pipelinesOverride = async () => {
        asks++
        onEntered()
        await gate
        return pipeAnswer([pipeItem(806, { title: 'Overlap row 806' })])
      }
      // Render #1 opens Pipelines and starts the 60ms race
      await clickTab('Pipelines')
      await Promise.race([entered, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: first pipelines request entered')), 5000))])
      // Render #2 overlaps while the first answer is still held
      await clickTab('Pipelines')
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
      await Promise.race([
        page.evaluate(() => window.__orcaRequest('__ping', null)),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: overlap bridge sync')), 5000))
      ])
      if (asks !== 1) throw new Error(`expected 1 shared list request across overlapping renders, got ${asks}`)
      release()
      release = null
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Overlap row 806')).catch(() => false), 'overlap row drawn', 2000)
      if (await page.$('#main .skeleton-list')) throw new Error('skeleton stuck after overlapping renders')
    } finally {
      release?.()
      pipelinesOverride = null
    }
  })

  await step('A4 cache.cleared: drops pending promises and reloads the badge', async () => {
    // 1. Reviews in-flight on Changes -> Clear cache -> open MR / PR before old reply settles
    await clickTab('Changes')
    await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
    let req = 0
    let onReq1
    const req1Entered = new Promise((r) => (onReq1 = r))
    let release1
    const gate1 = new Promise((r) => (release1 = r))
    let release2
    const gate2 = new Promise((r) => (release2 = r))
    let releaseP1
    const pGate1 = new Promise((r) => (releaseP1 = r))
    let releaseP2
    const pGate2 = new Promise((r) => (releaseP2 = r))
    try {
      reviewsOverride = async () => {
        const n = ++req
        if (n === 1) {
          onReq1()
          await gate1
          return rvAnswer([rvItem(810, { title: 'Old pre-clear MR' })])
        }
        await gate2
        return rvAnswer([rvItem(811, { title: 'Post-clear MR 811' }), rvItem(812, { title: 'Post-clear MR 812' })])
      }
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await req1Entered
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await until(() => req >= 2, 'cache.cleared dropped reviewsPending and asked badge again', 2000)
      await clickTab('MR / PR')
      // Release old pre-clear answer first: must NOT throw TypeError or draw error
      release1()
      await twoFrames()
      const errAfterOld = await page.$eval('.reviews .empty', (e) => e.textContent).catch(() => null)
      if (errAfterOld) throw new Error('error shown after old reply settled: ' + errAfterOld)
      release2()
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Post-clear MR 811')).catch(() => false), 'post-clear reviews drawn', 2000)
      await until(() => page.$eval('.badge.tb-reviews', (b) => b.textContent.trim() === '2').catch(() => false), 'badge updated to 2')

      // 2. Badge reloads on Changes without opening MR / PR
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'back on Changes')
      reviewsOverride = () => rvAnswer([rvItem(813), rvItem(814), rvItem(815), rvItem(816)])
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await until(() => page.$eval('.badge.tb-reviews', (b) => b.textContent.trim() === '4').catch(() => false), 'badge reloaded to 4 while on Changes', 2000)

      // 3. Pipelines in-flight -> leave tab -> Clear cache -> reopen Pipelines before old reply
      let pReq = 0
      let onP1
      const p1Entered = new Promise((r) => (onP1 = r))
      pipelinesOverride = async () => {
        const n = ++pReq
        if (n === 1) {
          onP1()
          await pGate1
          return pipeAnswer([pipeItem(817, { title: 'Old pre-clear pipe' })])
        }
        await pGate2
        return pipeAnswer([pipeItem(818, { title: 'Post-clear pipe 818' })])
      }
      await clickTab('Pipelines')
      await p1Entered
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'left Pipelines while loading')
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await clickTab('Pipelines')
      await until(() => pReq >= 2, 'new pipelines request started after cache.cleared', 2000)
      releaseP1()
      await twoFrames()
      releaseP2()
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Post-clear pipe 818')).catch(() => false), 'post-clear pipe drawn', 2000)
    } finally {
      release1?.()
      release2?.()
      releaseP1?.()
      releaseP2?.()
    }
  })

  await step('A5 reviews: late error from Clear cache does not replace a newer inbox', async () => {
    reviewsOverride = () => rvAnswer([rvItem(820, { title: 'Initial 820' })])
    await clickTab('MR / PR')
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Initial 820')).catch(() => false), 'initial 820 drawn')
    let req = 0
    let onClearReq
    const clearEntered = new Promise((r) => (onClearReq = r))
    let releaseClear
    const clearGate = new Promise((r) => (releaseClear = r))
    let releaseClear2
    const clear2Gate = new Promise((r) => (releaseClear2 = r))
    try {
      reviewsOverride = async () => {
        const n = ++req
        if (n === 1) {
          onClearReq()
          await clearGate
          throw new Error('LATE CLEAR ERROR')
        }
        return rvAnswer([rvItem(821, { title: 'Newer inbox 821' })])
      }
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await clearEntered
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Newer inbox 821')).catch(() => false), 'newer inbox drawn')
      releaseClear()
      await twoFrames()
      await twoFrames()
      const state1 = await page.evaluate(() => ({
        hasNewer: document.querySelector('#main')?.textContent.includes('Newer inbox 821') || false,
        hasErr: document.querySelector('#main')?.textContent.includes('LATE CLEAR ERROR') || false
      }))
      if (!state1.hasNewer || state1.hasErr) throw new Error('late clear error clobbered newer inbox: ' + JSON.stringify(state1))
      // Also across repository switch
      let onClear2
      const clear2Entered = new Promise((r) => (onClear2 = r))
      reviewsOverride = async (input) => {
        if (input?.repo === repo && input?.fresh) {
          onClear2()
          await clear2Gate
          throw new Error('OTHER REPO CLEAR ERROR')
        }
        return rvAnswer([rvItem(822, { title: 'Repo2 inbox 822' })])
      }
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await clear2Entered
      focusedRepo = repo2
      await refresh()
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'other').catch(() => false), 'switched to other')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Repo2 inbox 822')).catch(() => false), 'repo2 inbox drawn')
      releaseClear2()
      await twoFrames()
      await twoFrames()
      const state2 = await page.evaluate(() => ({
        hasRepo2: document.querySelector('#main')?.textContent.includes('Repo2 inbox 822') || false,
        hasErr: document.querySelector('#main')?.textContent.includes('OTHER REPO CLEAR ERROR') || false
      }))
      if (!state2.hasRepo2 || state2.hasErr) throw new Error('late clear error from previous repo clobbered new repo: ' + JSON.stringify(state2))
    } finally {
      releaseClear?.()
      releaseClear2?.()
      if (focusedRepo !== repo) {
        focusedRepo = repo
        await refresh()
        await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'back to app')
      }
    }
  })

  await step('A6 reviews: unchanged inbox keeps Show more merged working', async () => {
    const savedMore = handlers['reviews.moreMerged']
    let releasePage2
    const page2Gate = new Promise((r) => (releasePage2 = r))
    try {
      const base = rvAnswer([rvItem(830, { title: 'Base MR 830' })])
      let listCalls = 0
      reviewsOverride = () => (listCalls++, base)
      let onPage2
      const page2Entered = new Promise((r) => (onPage2 = r))
      handlers['reviews.moreMerged'] = async ({ page: pg } = {}) => {
        if (pg === 1) return { items: [rvItem(831, { state: 'merged', title: 'Merged page 1' })], moreMerged: true }
        onPage2()
        await page2Gate
        return { items: [rvItem(832, { state: 'merged', title: 'Merged page 2' })], moreMerged: true }
      }
      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Base MR 830')).catch(() => false), 'base 830 drawn')
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('All'))?.click())
      await until(() => page.$eval('.rv-more-btn', (b) => !b.disabled && b.textContent.includes('Show more merged')).catch(() => false), 'Show more merged ready')
      await page.evaluate(() => document.querySelector('.rv-more-btn')?.click())
      await page2Entered
      listCalls = 0
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => listCalls >= 1, 'identical reviews.list answered during page 2')
      await twoFrames()
      releasePage2()
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Merged page 2')).catch(() => false), 'page 2 merged item drawn', 2000)
      await until(() => page.$eval('.rv-more-btn', (b) => !b.disabled && b.textContent.includes('Show more merged')).catch(() => false), 'Show more button re-enabled', 2000)
    } finally {
      releasePage2?.()
      handlers['reviews.moreMerged'] = savedMore
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click())
    }
  })

  await step('A7 reviews: changed post does not force branch MR lookup', async () => {
    await ask({ eligible: true, kind: 'gitlab', items: [] })
    const before = mr.n
    let rvCalls = 0
    reviewsOverride = () => (rvCalls++, rvAnswer([rvItem(840, { title: 'Post item 840' })]))
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => rvCalls >= 1, 'reviews.list answered for visible post')
    await twoFrames()
    if (mr.n !== before) throw new Error(`visible reviews.changed forced ${mr.n - before} mr.branch call(s)`)
    try {
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        window.__post('reviews.changed', {})
      })
      await page.evaluate(() => window.__orcaRequest('__ping', null))
      await twoFrames()
      if (rvCalls !== 1) throw new Error(`hidden reviews.changed triggered ${rvCalls - 1} reviews.list call(s)`)
      if (mr.n !== before) throw new Error(`hidden reviews.changed forced ${mr.n - before} mr.branch call(s)`)
    } finally {
      await page.evaluate(() => {
        delete document.visibilityState
      })
    }
    // User Refresh still updates branch MR
    await refresh()
    await until(() => mr.n > before, 'toolbar Refresh forced mr.branch')
  })

  await step('A8 status: age line is outside live region and ticks quietly', async () => {
    const startAt = Date.now() - 60_000
    reviewsOverride = () =>
      rvAnswer([rvItem(850, { title: 'Live region item' })], {
        cache: { at: startAt, interval: 180000, failed: false, fromCache: true },
        holds: [{ host: 'gitlab.test', until: Date.now() + 10 * 60_000, scope: 'host' }]
      })
    await clickTab('MR / PR')
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('[data-rv-status]', (e) => e.textContent.includes('gitlab.test') && e.textContent.includes('1m')).catch(() => false), 'hold + 1m age shown')
    const checkDom = (sel) =>
      page.evaluate((s) => {
        const host = document.querySelector(s)
        const live = host?.querySelector('[role="status"]')
        const age = host?.querySelector('.cache-age-line, .cache-age')
        return {
          outerRole: host?.getAttribute('role') || null,
          hasLive: !!live,
          liveText: live?.textContent || '',
          hasAge: !!age,
          ageText: age?.textContent || '',
          ageLiveAttr: age?.getAttribute('aria-live') || null,
          ageInsideLive: !!age?.closest('[role="status"], [aria-live="polite"], [aria-live="assertive"]')
        }
      }, sel)
    const rvDom = await checkDom('[data-rv-status]')
    if (rvDom.outerRole === 'status' || rvDom.ageInsideLive || rvDom.ageLiveAttr !== 'off' || !rvDom.hasLive || !rvDom.liveText.includes('gitlab.test') || rvDom.liveText.includes('Updated')) {
      throw new Error('bad reviews live region layout: ' + JSON.stringify(rvDom))
    }
    await page.evaluate(() => {
      window.__liveMuts = 0
      window.__liveObs = new MutationObserver((ms) => (window.__liveMuts += ms.length))
      window.__liveObs.observe(document.querySelector('[data-rv-status] [role="status"]'), { childList: true, subtree: true, attributes: true, characterData: true })
      window.__savedDateNow = Date.now
      Date.now = () => window.__savedDateNow() + 2 * 60_000
      window.__gitxTick()
    })
    try {
      await until(() => page.$eval('[data-rv-status]', (e) => e.textContent.includes('3m')).catch(() => false), 'age ticked to 3m')
      await twoFrames()
      const liveMuts = await page.evaluate(() => (window.__liveObs.disconnect(), window.__liveMuts))
      if (liveMuts !== 0) throw new Error(`minute tick mutated live region ${liveMuts} time(s)`)
    } finally {
      await page.evaluate(() => {
        window.__liveObs?.disconnect()
        if (window.__savedDateNow) Date.now = window.__savedDateNow
      })
    }
    // Same isolation on Pipelines status
    pipelinesOverride = () =>
      pipeAnswer([pipeItem(851)], {
        cache: { at: startAt, interval: 15000, failed: false, fromCache: true },
        holds: [{ host: 'gitlab.test', until: Date.now() + 10 * 60_000, scope: 'host' }]
      })
    await clickTab('Pipelines')
    await until(() => page.$eval('[data-pl-status]', (e) => e.textContent.includes('gitlab.test') && e.textContent.includes('1m')).catch(() => false), 'pl hold + age shown')
    const plDom = await checkDom('[data-pl-status]')
    if (plDom.outerRole === 'status' || plDom.ageInsideLive || plDom.ageLiveAttr !== 'off' || !plDom.hasLive || !plDom.liveText.includes('gitlab.test') || plDom.liveText.includes('Updated')) {
      throw new Error('bad pipelines live region layout: ' + JSON.stringify(plDom))
    }
  })

  await step('A9 holds: search-only wording, one per host with latest until, clears at until', async () => {
    await clickTab('MR / PR')
    // (a1) Search-only hold gets search-specific text
    const searchUntil = Date.now() + 120_000
    reviewsOverride = () =>
      rvAnswer([rvItem(860)], {
        cache: { at: Date.now(), interval: 180000, failed: false, fromCache: true },
        holds: [{ host: 'github.test', until: searchUntil, scope: 'search' }]
      })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('[data-rv-status]', (e) => e.textContent.includes('github.test')).catch(() => false), 'search hold shown')
    const searchTxt = await page.$eval('[data-rv-status]', (e) => e.textContent)
    if (!/search/i.test(searchTxt) || searchTxt.includes('Requests resume at')) {
      throw new Error('search-only hold used host-wide wording: ' + searchTxt)
    }
    // (a2) Host-wide hold outlasting a search hold for one host -> one sentence with host-wide until
    const tEarly = Date.now() + 120_000
    const tLate = Date.now() + 300_000
    const lateFormatted = await page.evaluate((ms) => new Date(ms).toLocaleTimeString('en'), tLate)
    reviewsOverride = () =>
      rvAnswer([rvItem(861)], {
        cache: { at: Date.now(), interval: 180000, failed: false, fromCache: true },
        holds: [
          { host: 'github.test', until: tLate, scope: 'host' },
          { host: 'github.test', until: tEarly, scope: 'search' }
        ]
      })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('[data-rv-status]', (e, t) => e.textContent.includes(t), lateFormatted).catch(() => false), 'latest until shown', 2000)
    const bothTxt = await page.$eval('[data-rv-status]', (e) => e.textContent)
    const hostCount = (bothTxt.match(/github\.test/g) || []).length
    if (hostCount !== 1) throw new Error(`expected github.test once, got ${hostCount}: ${bothTxt}`)
    if (!bothTxt.includes('Requests resume at')) throw new Error('expected host-wide text when host scope is active: ' + bothTxt)
    // (b) Hold clears automatically at until without waiting for minute tick
    reviewsOverride = () =>
      rvAnswer([rvItem(862)], {
        cache: { at: Date.now(), interval: 180000, failed: false, fromCache: true },
        holds: [{ host: 'gitlab.test', until: Date.now() + 300, scope: 'host' }]
      })
    await page.evaluate(() => window.__post('reviews.changed', {}))
    await until(() => page.$eval('[data-rv-status]', (e) => e.textContent.includes('gitlab.test')).catch(() => false), 'short hold shown')
    await until(() => page.$eval('[data-rv-status]', (e) => !e.textContent.includes('gitlab.test')).catch(() => false), 'short hold cleared at until', 2000)
  })
  reviewsOverride = null
  pipelinesOverride = null
  pipeWatchOverride = null

  // ---------- Fix round 1, part B (B2 panel + B3 checks) ----------
  await step('B2 pipelines: watch with older timestamp does not reload', async () => {
    const t1 = 1_700_000_040_000
    const t2 = 1_700_000_050_000
    const t3 = 1_700_000_060_000
    await page.evaluate(() => {
      window.__origSetInterval = window.setInterval
      window.__origClearInterval = window.clearInterval
      window.__watchIntervals = []
      window.setInterval = (fn, ms, ...a) => {
        const id = window.__origSetInterval(fn, ms, ...a)
        if (typeof fn === 'function' && ms === 10000) window.__watchIntervals.push({ id, fn: () => fn(...a), cleared: false })
        return id
      }
      window.clearInterval = (id) => {
        for (const it of window.__watchIntervals) if (it.id === id) it.cleared = true
        return window.__origClearInterval(id)
      }
    })
    try {
      let asks = 0
      let watchHits = 0
      pipelinesOverride = () => (asks++, pipeAnswer([pipeItem(901, { title: 'Current at t2' })], { cache: { at: t2, interval: 15000, failed: false, fromCache: true } }))
      pipeWatchOverride = () => (watchHits++, { ok: true, at: t2 })
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      watchHits = 0
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Current at t2')).catch(() => false), 't2 row drawn')
      await until(() => watchHits >= 1, 'initial watch answered')
      const fireHeartbeat = () =>
        page.evaluate(() => {
          const active = window.__watchIntervals.filter((x) => !x.cleared)
          for (const x of active) x.fn()
          return active.length
        })
      // Older watch time (t1 < t2) must NOT trigger a reload
      asks = 0
      watchHits = 0
      pipeWatchOverride = () => (watchHits++, { ok: true, at: t1 })
      if (!(await fireHeartbeat())) throw new Error('no watch interval registered')
      await until(() => watchHits >= 1, 'older watch answered')
      await twoFrames()
      if (asks !== 0) throw new Error(`older watch timestamp triggered ${asks} reload(s)`)
      // Newer watch time (t3 > t2) DOES trigger one reload
      pipelinesOverride = () => (asks++, pipeAnswer([pipeItem(902, { title: 'Newer at t3' })], { cache: { at: t3, interval: 15000, failed: false, fromCache: true } }))
      watchHits = 0
      pipeWatchOverride = () => (watchHits++, { ok: true, at: t3 })
      await fireHeartbeat()
      await until(() => asks >= 1 && page.$eval('.pipes-tab', (e) => e.textContent.includes('Newer at t3')).catch(() => false), 'newer watch timestamp reloaded list', 2000)
    } finally {
      await page.evaluate(() => {
        if (window.__origSetInterval) window.setInterval = window.__origSetInterval
        if (window.__origClearInterval) window.clearInterval = window.__origClearInterval
      })
    }
  })

  await step('B3 reviews: changed post host filtering (desktop vs remote)', async () => {
    const LOC = locator('test-host', repo)
    try {
      // Desktop repo: a remote machine's post must not ask or redraw
      await clickTab('MR / PR')
      reviewsOverride = () => rvAnswer([rvItem(910, { title: 'Desktop only item' })])
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Desktop only item')).catch(() => false), 'desktop item drawn')
      let desktopCalls = 0
      reviewsOverride = () => (desktopCalls++, rvAnswer([rvItem(911, { title: 'Leaked remote item' })]))
      await page.evaluate(() => window.__post('reviews.changed', { host: 'test-host' }))
      await twoFrames()
      if (desktopCalls !== 0) throw new Error(`remote post triggered ${desktopCalls} request(s) on desktop repo`)
      if (await page.$eval('.reviews', (e) => e.textContent.includes('Leaked remote item'))) throw new Error('remote post redrew desktop list')

      // Remote repo: a desktop post (no host) and another host's post must not ask or redraw; matching host must
      handlers['repo.resolve'] = async () => ({ focused: LOC, workspaces: [{ name: 'main', branch: 'main', path: LOC, repoName: 'app', main: true }] })
      rewrite = { from: LOC, to: repo }
      reviewsOverride = () => rvAnswer([rvItem(912, { title: 'Remote host item' })])
      await page.evaluate(() => localStorage.clear())
      await page.reload({ waitUntil: 'domcontentloaded' })
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app'), 'remote repo loaded')
      await clickTab('MR / PR')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Remote host item')).catch(() => false), 'remote item drawn')
      let remoteCalls = 0
      reviewsOverride = () => (remoteCalls++, rvAnswer([rvItem(913, { title: 'Updated remote item' })]))
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await page.evaluate(() => window.__post('reviews.changed', { host: 'other-host' }))
      await twoFrames()
      if (remoteCalls !== 0) throw new Error(`desktop or other-host post triggered ${remoteCalls} request(s) on remote repo`)
      await page.evaluate(() => window.__post('reviews.changed', { host: 'test-host' }))
      await until(() => remoteCalls === 1 && page.$eval('.reviews', (e) => e.textContent.includes('Updated remote item')).catch(() => false), 'matching remote host post redrew list', 2000)
    } finally {
      rewrite = null
      handlers['repo.resolve'] = realResolve
      reviewsOverride = null
      await page.evaluate(() => localStorage.clear())
      await page.reload({ waitUntil: 'domcontentloaded' })
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app'), 'restored local repo')
    }
  })

  await step('B3 pipelines: pagehide sends watch visible false', async () => {
    const watchCalls = []
    pipelinesOverride = () => pipeAnswer([pipeItem(920, { title: 'Pagehide row' })])
    pipeWatchOverride = (input) => (watchCalls.push(input), { ok: true, at: null })
    await clickTab('Pipelines')
    await until(() => watchCalls.some((c) => c.visible === true && c.repo === repo && typeof c.id === 'string' && c.id.length > 0), 'watch visible true sent')
    const sid = watchCalls.find((c) => c.visible === true).id
    watchCalls.length = 0
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
    await until(() => watchCalls.some((c) => c.visible === false && c.repo === repo && c.id === sid), 'pagehide sent watch visible false', 2000)
  })
  reviewsOverride = null
  pipelinesOverride = null
  pipeWatchOverride = null

  // ---------- Fix round 2 (D1, D2) ----------
  await step('D1 pipelines: reopen after account switch never shows previous account rows', async () => {
    let releaseB = null
    try {
      pipelinesOverride = () =>
        pipeAnswer([pipeItem(930, { title: 'Account A secret pipe' })], {
          cache: { at: Date.now() - 10_000, interval: null, failed: false, fromCache: true, stored: true }
        })
      pipeWatchOverride = () => ({ ok: true, at: null })
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Account A secret pipe')).catch(() => false), 'account A row drawn')
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'back on Changes')
      let enteredB = false
      const gateB = new Promise((r) => (releaseB = r))
      pipelinesOverride = async () => {
        enteredB = true
        await gateB
        return pipeAnswer([pipeItem(931, { title: 'Account B pipe 931' })], {
          cache: { at: Date.now(), interval: null, failed: false, fromCache: false, stored: true }
        })
      }
      await page.evaluate(() => {
        window.__d1SawA = false
        window.__d1SawRows = false
        const main = document.querySelector('#main')
        const inspect = () => {
          if (main.textContent.includes('Account A secret pipe')) window.__d1SawA = true
          if (main.querySelector('.pipe-row')) window.__d1SawRows = true
        }
        window.__d1Obs = new MutationObserver(inspect)
        window.__d1Obs.observe(main, { childList: true, subtree: true, characterData: true })
      })
      await clickTab('Pipelines')
      await until(() => enteredB, 'account B request entered', 5000)
      await twoFrames()
      const immediate = await page.evaluate(() => ({
        sawA: window.__d1SawA || document.querySelector('#main').textContent.includes('Account A secret pipe'),
        sawRows: window.__d1SawRows || document.querySelectorAll('#main .pipe-row').length > 0
      }))
      if (immediate.sawA || immediate.sawRows) {
        await page.evaluate(() => window.__d1Obs?.disconnect())
        throw new Error('previous account row was visible while account B answer was held: ' + JSON.stringify(immediate))
      }
      await until(() => page.$('#main .skeleton-list').then(Boolean), 'loading skeleton shown while account B is held', 2000)
      const whileHeld = await page.evaluate(() => {
        window.__d1Obs?.disconnect()
        return {
          sawA: window.__d1SawA || document.querySelector('#main').textContent.includes('Account A secret pipe'),
          sawRows: window.__d1SawRows || document.querySelectorAll('#main .pipe-row').length > 0
        }
      })
      if (whileHeld.sawA || whileHeld.sawRows) {
        throw new Error('previous account row appeared while account B answer was held: ' + JSON.stringify(whileHeld))
      }
      releaseB()
      releaseB = null
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Account B pipe 931')).catch(() => false), 'account B row drawn', 2000)
      if (await page.$eval('#main', (e) => e.textContent.includes('Account A secret pipe'))) {
        throw new Error('account A row still visible after account B arrived')
      }
      // Fast cached reopen: draws worker's cached answer with no loading state flash
      pipelinesOverride = () =>
        pipeAnswer([pipeItem(931, { title: 'Account B pipe 931' })], {
          cache: { at: Date.now(), interval: null, failed: false, fromCache: true, stored: true }
        })
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes before cached reopen')
      const fast = await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            let sawSkeleton = false
            const main = document.querySelector('#main')
            const check = () => {
              if (main.querySelector('.skeleton-list')) sawSkeleton = true
              if (main.querySelector('.pipes-tab') && main.textContent.includes('Account B pipe 931')) {
                obs.disconnect()
                clearTimeout(timer)
                resolve({ elapsed: performance.now() - t0, sawSkeleton })
              }
            }
            const obs = new MutationObserver(check)
            obs.observe(main, { childList: true, subtree: true })
            const timer = setTimeout(() => {
              obs.disconnect()
              reject(new Error('timed out waiting for fast cached reopen'))
            }, 3000)
            const t0 = performance.now()
            ;[...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('Pipelines')).click()
            check()
          })
      )
      if (fast.sawSkeleton) throw new Error('loading state was shown on fast cached reopen')
      if (fast.elapsed > 300) throw new Error(`fast cached reopen took ${Math.round(fast.elapsed)}ms (> 300ms)`)
    } finally {
      releaseB?.()
      await page.evaluate(() => window.__d1Obs?.disconnect()).catch(() => {})
      pipelinesOverride = null
      pipeWatchOverride = null
    }
  })

  const watchHandled = () => page.evaluate(() => window.__watchHandled)
  const pipesHandled = () => page.evaluate(() => window.__pipesHandled)
  const reviewsHandled = () => page.evaluate(() => window.__reviewsHandled)
  const moreMergedHandled = () => page.evaluate(() => window.__moreMergedHandled)
  const syncBridge = (label = 'bridge sync', ms = 5000) =>
    Promise.race([
      page.evaluate(() => window.__orcaRequest('__ping', null)),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))
    ])
  const waitWatchHandled = async (n, label, ms = 5000) => {
    await until(() => watchHandled().then((c) => c >= n), label, ms)
    await syncBridge(label + ' bridge', ms)
  }
  const waitPipesHandled = async (n, label, ms = 5000) => {
    await until(() => pipesHandled().then((c) => c >= n), label, ms)
    await syncBridge(label + ' bridge', ms)
  }
  const waitReviewsHandled = async (n, label, ms = 5000) => {
    await until(() => reviewsHandled().then((c) => c >= n), label, ms)
    await syncBridge(label + ' bridge', ms)
  }
  const waitMoreMergedHandled = async (n, label, ms = 5000) => {
    await until(() => moreMergedHandled().then((c) => c >= n), label, ms)
    await syncBridge(label + ' bridge', ms)
  }
  const captureWatchIntervals = () =>
    page.evaluate(() => {
      window.__origSetInterval = window.setInterval
      window.__origClearInterval = window.clearInterval
      window.__watchIntervals = []
      window.setInterval = (fn, ms, ...a) => {
        const id = window.__origSetInterval(fn, ms, ...a)
        if (typeof fn === 'function' && ms === 10000) window.__watchIntervals.push({ id, fn: () => fn(...a), cleared: false })
        return id
      }
      window.clearInterval = (id) => {
        for (const it of window.__watchIntervals) if (it.id === id) it.cleared = true
        return window.__origClearInterval(id)
      }
    })
  const restoreWatchIntervals = () =>
    page.evaluate(() => {
      if (window.__origSetInterval) window.setInterval = window.__origSetInterval
      if (window.__origClearInterval) window.clearInterval = window.__origClearInterval
    })
  const fireWatchHeartbeat = () =>
    page.evaluate(() => {
      const active = window.__watchIntervals.filter((x) => !x.cleared)
      for (const x of active) x.fn()
      return active.length
    })

  await step('D2 pipelines: cold load with stored cache detects revoked access on next null watch', async () => {
    const t1 = 1_700_000_070_000
    let releaseCold = null
    await captureWatchIntervals()
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      let coldEntered = false
      const coldGate = new Promise((r) => (releaseCold = r))
      pipeWatchOverride = () => ({ ok: true, at: null })
      pipelinesOverride = async () => {
        coldEntered = true
        await coldGate
        return pipeAnswer([pipeItem(940, { title: 'Cold stored pipe 940' })], {
          cache: { at: t1, interval: 15000, failed: false, fromCache: false, stored: true }
        })
      }
      await clickTab('Pipelines')
      await until(() => coldEntered, 'cold list request entered', 5000)
      await waitWatchHandled(w0 + 1, 'first watch answered null and handled')
      releaseCold()
      releaseCold = null
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Cold stored pipe 940')).catch(() => false), 'cold stored row drawn', 3000)
      await waitPipesHandled(p0 + 1, 'cold stored list handled')
      let asks = 0
      pipelinesOverride = () => {
        asks++
        throw new Error('Sign-in error after cold revoke (HTTP 401)')
      }
      pipeWatchOverride = () => ({ ok: true, at: null })
      if (!(await fireWatchHeartbeat())) throw new Error('no watch interval registered')
      await waitWatchHandled(w0 + 2, 'post-revoke null ping handled')
      await until(
        () => asks >= 1 && page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('Sign-in error after cold revoke (HTTP 401)')).catch(() => false),
        'revoked access detected on null watch after cold stored load',
        2000
      )
      await waitPipesHandled(p0 + 2, 'revocation error handled')
      if ((await page.$$('.pipe-row')).length !== 0) throw new Error('stale rows remained after cold revoke')
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 3, 'second post-revoke null ping handled')
      if (asks !== 1) throw new Error(`expected 1 read on invalidation, got ${asks}`)
    } finally {
      releaseCold?.()
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  await step('D2 pipelines: unstored answer with null watch does not reload on later pings', async () => {
    const t1 = 1_700_000_080_000
    await captureWatchIntervals()
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      let asks = 0
      pipelinesOverride = () => (
        asks++,
        pipeAnswer([pipeItem(941, { title: 'Unstored cache-off pipe 941' })], {
          cache: { at: t1, interval: 15000, failed: false, fromCache: false, stored: false }
        })
      )
      pipeWatchOverride = () => ({ ok: true, at: null })
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Unstored cache-off pipe 941')).catch(() => false), 'unstored row drawn', 3000)
      await waitPipesHandled(p0 + 1, 'initial unstored list handled')
      await waitWatchHandled(w0 + 1, 'initial watch answered null and handled')
      if (asks !== 1) throw new Error(`expected 1 initial read with stored: false, got ${asks}`)
      if (!(await fireWatchHeartbeat())) throw new Error('no watch interval registered')
      await waitWatchHandled(w0 + 2, 'second null ping handled')
      if (asks !== 1) throw new Error(`unstored answer triggered reload on second null ping: asks=${asks}`)
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 3, 'third null ping handled')
      if (asks !== 1) throw new Error(`unstored answer triggered reload on third null ping: asks=${asks}`)
    } finally {
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  // ---------- Fix round 2b (V4, V3, V5, V1, V2) ----------
  await step('V4 pipelines: stored answer with repeated null watches reads at most once more', async () => {
    const t1 = 1_700_000_090_000
    let releaseCold = null
    await captureWatchIntervals()
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      let asks = 0
      let coldEntered = false
      const coldGate = new Promise((r) => (releaseCold = r))
      pipeWatchOverride = () => ({ ok: true, at: null })
      pipelinesOverride = async () => {
        asks++
        if (asks === 1) {
          coldEntered = true
          await coldGate
        }
        return pipeAnswer([pipeItem(945, { title: 'V4 stored row' })], {
          cache: { at: t1, interval: 15000, failed: false, fromCache: true, stored: true }
        })
      }
      await clickTab('Pipelines')
      await until(() => coldEntered, 'V4 initial list entered', 5000)
      await waitWatchHandled(w0 + 1, 'V4 ping 1 null handled')
      releaseCold()
      releaseCold = null
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('V4 stored row')).catch(() => false), 'V4 row drawn', 3000)
      await waitPipesHandled(p0 + 1, 'V4 initial list handled')
      if (asks !== 1) throw new Error(`expected 1 initial list read, got ${asks}`)
      if (!(await fireWatchHeartbeat())) throw new Error('no watch interval registered')
      await waitWatchHandled(w0 + 2, 'V4 ping 2 null handled')
      await waitPipesHandled(p0 + 2, 'V4 invalidation list handled')
      if (asks !== 2) throw new Error(`expected 2 list requests after first invalidation ping, got ${asks}`)
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 3, 'V4 ping 3 null handled')
      if (asks !== 2) throw new Error(`expected 2 list requests over three null pings, got ${asks}`)
      // A watch answer with a time arms the next invalidation again
      pipeWatchOverride = () => ({ ok: true, at: t1 })
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 4, 'V4 confirming watch handled')
      if (asks !== 2) throw new Error(`confirming watch at same time triggered reload: asks=${asks}`)
      pipeWatchOverride = () => ({ ok: true, at: null })
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 5, 'V4 post-confirm null ping handled')
      await waitPipesHandled(p0 + 3, 'V4 re-armed invalidation list handled')
      if (asks !== 3) throw new Error(`expected 3 list requests after confirmed time then null, got ${asks}`)
    } finally {
      releaseCold?.()
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  await step('V3 pipelines: null watch invalidation rejects earlier in-flight list answer', async () => {
    const t1 = 1_700_000_100_000
    const t2 = t1 + 10_000
    const t3 = t1 + 1_000
    const tMid = t1 + 5_000
    let release2 = null
    let release3 = null
    await captureWatchIntervals()
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      let reqCount = 0
      let req2Entered = false
      let req3Entered = false
      const gate2 = new Promise((r) => (release2 = r))
      const gate3 = new Promise((r) => (release3 = r))
      pipeWatchOverride = () => ({ ok: true, at: t1 })
      pipelinesOverride = async () => {
        const n = ++reqCount
        if (n === 1) {
          return pipeAnswer([pipeItem(946, { title: 'V3 stored row 1' })], {
            cache: { at: t1, interval: 15000, failed: false, fromCache: true, stored: true }
          })
        }
        if (n === 2) {
          req2Entered = true
          await gate2
          return pipeAnswer([pipeItem(947, { title: 'V3 stale in-flight row 2' })], {
            cache: { at: t2, interval: 15000, failed: false, fromCache: false, stored: true }
          })
        }
        if (n === 3) {
          req3Entered = true
          await gate3
          return pipeAnswer([pipeItem(948, { title: 'V3 replacement row 3' })], {
            cache: { at: t3, interval: 15000, failed: false, fromCache: false, stored: true }
          })
        }
        return pipeAnswer([pipeItem(949, { title: 'V3 newer row 4' })], {
          cache: { at: tMid, interval: 15000, failed: false, fromCache: true, stored: true }
        })
      }
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('V3 stored row 1')).catch(() => false), 'V3 row 1 drawn', 3000)
      await waitPipesHandled(p0 + 1, 'V3 list 1 handled')
      await waitWatchHandled(w0 + 1, 'V3 initial watch handled')
      // Start list #2 in flight and hold it
      await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
      await until(() => req2Entered, 'V3 in-flight list 2 entered', 5000)
      // Deliver null watch -> starts held replacement read #3 while keeping row 1 on screen
      pipeWatchOverride = () => ({ ok: true, at: null })
      if (!(await fireWatchHeartbeat())) throw new Error('no watch interval registered')
      await waitWatchHandled(w0 + 2, 'V3 null watch handled')
      await until(() => req3Entered, 'V3 replacement read 3 entered', 5000)
      if (!(await page.$eval('#main', (e) => e.textContent.includes('V3 stored row 1')))) {
        throw new Error('rows were blanked while replacement read was held')
      }
      // Release earlier list #2 -> must not be painted and must not record t2
      release2()
      release2 = null
      await waitPipesHandled(p0 + 2, 'V3 earlier list 2 handled')
      const afterStale = await page.evaluate(() => ({
        hasRow1: document.querySelector('#main').textContent.includes('V3 stored row 1'),
        hasStale2: document.querySelector('#main').textContent.includes('V3 stale in-flight row 2')
      }))
      if (afterStale.hasStale2 || !afterStale.hasRow1) {
        throw new Error('earlier in-flight list answer was painted after null invalidation: ' + JSON.stringify(afterStale))
      }
      // Extra null ping while #3 is held must not trigger a 4th request (stale #2 did not re-arm watch time)
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 3, 'V3 extra null watch handled')
      if (reqCount !== 3) throw new Error(`stale in-flight answer re-armed invalidation: reqCount=${reqCount}`)
      // Release replacement #3 (t3 < tMid < t2): row 3 lands, and watch at tMid triggers #4 (proving t2 was not recorded)
      release3()
      release3 = null
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('V3 replacement row 3')).catch(() => false), 'V3 row 3 drawn', 3000)
      await waitPipesHandled(p0 + 3, 'V3 replacement list 3 handled')
      pipeWatchOverride = () => ({ ok: true, at: tMid })
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 4, 'V3 tMid watch handled')
      await until(() => reqCount >= 4 && page.$eval('.pipes-tab', (e) => e.textContent.includes('V3 newer row 4')).catch(() => false), 'V3 row 4 drawn from tMid > t3', 2000)
    } finally {
      release2?.()
      release3?.()
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  await step('V5 pipelines: held null watch sent before stored list is ignored after list arrives', async () => {
    const t1 = 1_700_000_110_000
    let releaseWatch1 = null
    await captureWatchIntervals()
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      let watch1Entered = false
      let watchCount = 0
      const watch1Gate = new Promise((r) => (releaseWatch1 = r))
      pipeWatchOverride = async () => {
        watchCount++
        if (watchCount === 1) {
          watch1Entered = true
          await watch1Gate
        }
        return { ok: true, at: null }
      }
      let asks = 0
      pipelinesOverride = () => (
        asks++,
        pipeAnswer([pipeItem(950, { title: 'V5 stored row' })], {
          cache: { at: t1, interval: 15000, failed: false, fromCache: false, stored: true }
        })
      )
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('V5 stored row')).catch(() => false), 'V5 stored row drawn', 3000)
      await waitPipesHandled(p0 + 1, 'V5 stored list handled')
      await until(() => watch1Entered, 'V5 initial watch entered', 5000)
      if (asks !== 1) throw new Error(`expected 1 list request before watch resolved, got ${asks}`)
      // Release the watch sent before the list was accepted -> must be ignored (no second list request)
      releaseWatch1()
      releaseWatch1 = null
      await waitWatchHandled(w0 + 1, 'V5 held initial null watch handled')
      if (asks !== 1) throw new Error(`stale null watch sent before list triggered reload: asks=${asks}`)
      // Next watch sent after the list WAS accepted still detects revoked access
      pipelinesOverride = () => {
        asks++
        throw new Error('V5 revoked access (HTTP 401)')
      }
      if (!(await fireWatchHeartbeat())) throw new Error('no watch interval registered')
      await waitWatchHandled(w0 + 2, 'V5 post-list revoke null ping handled')
      await until(
        () => asks >= 2 && page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('V5 revoked access (HTTP 401)')).catch(() => false),
        'V5 revoked access detected on watch sent after list',
        2000
      )
      await waitPipesHandled(p0 + 2, 'V5 revocation error handled')
      if ((await page.$$('.pipe-row')).length !== 0) throw new Error('V5 stale rows remained after revoke')
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 3, 'V5 extra null ping after revoke handled')
      if (asks !== 2) throw new Error(`expected 2 list requests total after revoke, got ${asks}`)
    } finally {
      releaseWatch1?.()
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  await step('V1 pipelines: hide and show reloads once without showing earlier rows', async () => {
    const t1 = 1_700_000_120_000
    const t2 = t1 + 10_000
    let releaseB = null
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      pipelinesOverride = () =>
        pipeAnswer([pipeItem(955, { title: 'V1 account A row' })], {
          cache: { at: t1, interval: 15000, failed: false, fromCache: true, stored: true }
        })
      pipeWatchOverride = () => ({ ok: true, at: t1 })
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('V1 account A row')).catch(() => false), 'V1 account A row drawn', 3000)
      // Hide panel
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('V1 hide bridge sync')
      let asks = 0
      let enteredB = false
      const gateB = new Promise((r) => (releaseB = r))
      pipelinesOverride = async () => {
        asks++
        enteredB = true
        await gateB
        return pipeAnswer([pipeItem(956, { title: 'V1 account B row' })], {
          cache: { at: t2, interval: 15000, failed: false, fromCache: false, stored: false }
        })
      }
      pipeWatchOverride = () => ({ ok: true, at: t1 })
      await page.evaluate(() => {
        window.__v1SawA = false
        window.__v1SawRows = false
        const main = document.querySelector('#main')
        const check = () => {
          if (main.textContent.includes('V1 account A row')) window.__v1SawA = true
          if (main.querySelector('.pipe-row')) window.__v1SawRows = true
        }
        check()
        window.__v1Obs = new MutationObserver(check)
        window.__v1Obs.observe(main, { childList: true, subtree: true, characterData: true })
      })
      // Show panel and fire visibilitychange + ResizeObserver (viewport change) + focus
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      })
      await page.setViewport({ width: 342, height: 820 })
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await until(() => enteredB, 'V1 show triggered pipelines request', 2000)
      await syncBridge('V1 show bridge sync')
      if (asks !== 1) throw new Error(`expected exactly 1 list request on hide and show, got ${asks}`)
      const whileHeld = await page.evaluate(() => ({
        sawA: window.__v1SawA || document.querySelector('#main').textContent.includes('V1 account A row'),
        sawRows: window.__v1SawRows || document.querySelectorAll('#main .pipe-row').length > 0
      }))
      if (whileHeld.sawA || whileHeld.sawRows) {
        throw new Error('earlier rows were visible after hide and show while new answer was held: ' + JSON.stringify(whileHeld))
      }
      await until(() => page.$('#main .skeleton-list').then(Boolean), 'V1 loading skeleton shown while held', 2000)
      await page.evaluate(() => window.__v1Obs?.disconnect())
      releaseB()
      releaseB = null
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('V1 account B row')).catch(() => false), 'V1 account B row drawn', 3000)
      await syncBridge('V1 post-draw bridge sync')
      if (asks !== 1) throw new Error(`expected 1 list request total after show settled, got ${asks}`)
      // Cached hide and show draws without loading state and sends 1 request
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('V1 second hide bridge sync')
      let cachedAsks = 0
      pipelinesOverride = () => (
        cachedAsks++,
        pipeAnswer([pipeItem(957, { title: 'V1 cached B row' })], {
          cache: { at: t2 + 1000, interval: 15000, failed: false, fromCache: true, stored: true }
        })
      )
      const fast = await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            let sawSkeleton = false
            const main = document.querySelector('#main')
            const check = () => {
              if (main.querySelector('.skeleton-list')) sawSkeleton = true
              if (main.querySelector('.pipes-tab') && main.textContent.includes('V1 cached B row')) {
                obs.disconnect()
                clearTimeout(timer)
                resolve({ elapsed: performance.now() - t0, sawSkeleton })
              }
            }
            const obs = new MutationObserver(check)
            obs.observe(main, { childList: true, subtree: true })
            const timer = setTimeout(() => {
              obs.disconnect()
              reject(new Error('timed out waiting for V1 cached show'))
            }, 3000)
            const t0 = performance.now()
            Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
            document.dispatchEvent(new Event('visibilitychange'))
            window.dispatchEvent(new Event('focus'))
            check()
          })
      )
      await syncBridge('V1 cached show bridge sync')
      if (fast.sawSkeleton) throw new Error('loading state was shown on cached hide and show')
      if (fast.elapsed > 300) throw new Error(`cached hide and show took ${Math.round(fast.elapsed)}ms (> 300ms)`)
      if (cachedAsks !== 1) throw new Error(`expected 1 list request on cached hide and show, got ${cachedAsks}`)
    } finally {
      releaseB?.()
      await page.evaluate(() => {
        window.__v1Obs?.disconnect()
        delete document.visibilityState
        document.dispatchEvent(new Event('visibilitychange'))
      }).catch(() => {})
      await page.setViewport({ width: 340, height: 820 }).catch(() => {})
      pipelinesOverride = null
      pipeWatchOverride = null
    }
  })

  await step('V2 pipelines: reopen while destination tab is pending removes old rows at once', async () => {
    let releaseSettings = null
    let releaseReopen = null
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      pipelinesOverride = () =>
        pipeAnswer([pipeItem(960, { title: 'V2 old pipe 960' })], {
          cache: { at: Date.now() - 5000, interval: null, failed: false, fromCache: true, stored: true }
        })
      pipeWatchOverride = () => ({ ok: true, at: null })
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('V2 old pipe 960')).catch(() => false), 'V2 old row drawn', 3000)
      let settingsEntered = false
      const settingsGate = new Promise((r) => (releaseSettings = r))
      holdConfigList = async () => {
        settingsEntered = true
        await settingsGate
      }
      await page.evaluate(() => document.querySelector('#toolbar button[title*="Git settings"]')?.click())
      await until(() => settingsEntered, 'V2 settings view pending', 3000)
      // Verify #main was not blanked when leaving Pipelines for a pending destination view
      if (!(await page.$eval('#main', (e) => e.textContent.includes('V2 old pipe 960')))) {
        throw new Error('#main was blanked on tab change before destination resolved')
      }
      let reopenEntered = false
      const reopenGate = new Promise((r) => (releaseReopen = r))
      pipelinesOverride = async () => {
        reopenEntered = true
        await reopenGate
        return pipeAnswer([pipeItem(961, { title: 'V2 new pipe 961' })], {
          cache: { at: Date.now(), interval: null, failed: false, fromCache: false, stored: true }
        })
      }
      // Click Pipelines while Settings is still pending and check #main immediately during the short wait
      const atClick = await page.evaluate(() => {
        ;[...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('Pipelines')).click()
        const main = document.querySelector('#main')
        return {
          hasOld: main.textContent.includes('V2 old pipe 960'),
          rows: main.querySelectorAll('.pipe-row').length
        }
      })
      if (atClick.hasOld || atClick.rows > 0) {
        throw new Error('old rows stayed in #main on reopen while destination view was pending: ' + JSON.stringify(atClick))
      }
      await until(() => reopenEntered, 'V2 reopen request entered', 3000)
      await until(() => page.$('#main .skeleton-list').then(Boolean), 'V2 loading skeleton shown while held', 2000)
      if (await page.$eval('#main', (e) => e.textContent.includes('V2 old pipe 960'))) {
        throw new Error('V2 old row still present while held')
      }
      releaseReopen()
      releaseReopen = null
      releaseSettings()
      releaseSettings = null
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('V2 new pipe 961')).catch(() => false), 'V2 new row drawn', 3000)
    } finally {
      releaseReopen?.()
      releaseSettings?.()
      holdConfigList = null
      pipelinesOverride = null
      pipeWatchOverride = null
    }
  })

  // ---------- Fix round 2c (D3, D4, W1, W4) ----------
  await step('D3 reviews: changed inbox while merged page 1 is pending loads replacement', async () => {
    const savedMore = handlers['reviews.moreMerged']
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let release1 = null
    let releaseRepl = null
    let releaseErr = null
    try {
      let base = rvAnswer([rvItem(970, { title: 'D3 base 1' })])
      reviewsOverride = () => base
      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('D3 base 1')).catch(() => false), 'D3 base 1 drawn', 3000)
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click())
      await until(() => page.$eval('.rv-tabs button.on', (b) => b.textContent.includes('Open')).catch(() => false), 'on Open tab', 2000)

      let moreCalls = 0
      let onPage1
      const page1Entered = new Promise((r) => (onPage1 = r))
      const page1Gate = new Promise((r) => (release1 = r))
      let onRepl
      const replEntered = new Promise((r) => (onRepl = r))
      const replGate = new Promise((r) => (releaseRepl = r))
      handlers['reviews.moreMerged'] = async ({ page: pg } = {}) => {
        if (pg !== 1) return { items: [], moreMerged: false }
        const n = ++moreCalls
        if (n === 1) {
          onPage1()
          await page1Gate
          return { items: [rvItem(971, { state: 'merged', title: 'D3 stale merged 1' })], moreMerged: true }
        }
        if (n === 2) {
          onRepl()
          await replGate
          return { items: [rvItem(972, { state: 'merged', title: 'D3 fresh merged 1' })], moreMerged: true }
        }
        return { items: [], moreMerged: false }
      }

      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('All'))?.click())
      await withDeadline(page1Entered, 'D3 merged page 1 entered')
      await until(() => page.$eval('.rv-more', (e) => e.textContent.includes('Loading merged')).catch(() => false), 'D3 loading footer shown', 2000)

      // A newer changed inbox arrives while page 1 is pending, bumping reviewsMoreFloor
      base = rvAnswer([rvItem(973, { title: 'D3 base 2' })])
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('D3 base 2')).catch(() => false), 'D3 base 2 drawn', 2000)
      await until(() => page.$eval('.rv-more', (e) => e.textContent.includes('Loading merged')).catch(() => false), 'D3 loading footer still shown after base redraw', 2000)

      // Release stale page 1; replacement must start BEFORE any further post
      release1()
      release1 = null
      await withDeadline(replEntered, 'D3 replacement merged page 1 entered before any further post', 2000)
      // While the replacement is held, an identical inbox post must not start a third merged request
      const rvBefore = await reviewsHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rvBefore + 1, 'D3 identical inbox handled while replacement held')
      if (moreCalls !== 2) throw new Error(`expected 2 moreMerged calls while replacement held, got ${moreCalls}`)

      // Release the replacement and verify rows and footer
      const mmBefore = await moreMergedHandled()
      releaseRepl()
      releaseRepl = null
      await waitMoreMergedHandled(mmBefore + 1, 'D3 replacement merged page 1 handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('D3 fresh merged 1')).catch(() => false), 'D3 replacement merged page 1 drawn', 2000)
      await until(() => page.$eval('.rv-more-btn', (b) => !b.disabled && b.textContent.includes('Show more merged')).catch(() => false), 'D3 Show more merged ready', 2000)
      if (await page.$eval('.reviews', (e) => e.textContent.includes('D3 stale merged 1'))) {
        throw new Error('D3 stale merged page 1 was drawn')
      }
      await syncBridge('D3 resolved replacement bridge')
      if (moreCalls !== 2) throw new Error(`expected 2 moreMerged calls for resolved drop, got ${moreCalls}`)

      // Also when the dropped page 1 rejects instead of resolving
      let errCalls = 0
      let onErr1
      const err1Entered = new Promise((r) => (onErr1 = r))
      const err1Gate = new Promise((r) => (releaseErr = r))
      let onErrRepl
      const errReplEntered = new Promise((r) => (onErrRepl = r))
      handlers['reviews.moreMerged'] = async ({ page: pg } = {}) => {
        if (pg !== 1) return { items: [], moreMerged: false }
        const n = ++errCalls
        if (n === 1) {
          onErr1()
          await err1Gate
          throw new Error('D3 stale page 1 failure')
        }
        onErrRepl()
        return { items: [rvItem(974, { state: 'merged', title: 'D3 recovered after reject' })], moreMerged: true }
      }
      base = rvAnswer([rvItem(975, { title: 'D3 base 3' })])
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await withDeadline(err1Entered, 'D3 rejecting page 1 entered')
      base = rvAnswer([rvItem(976, { title: 'D3 base 4' })])
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('D3 base 4')).catch(() => false), 'D3 base 4 drawn', 2000)
      releaseErr()
      releaseErr = null
      await withDeadline(errReplEntered, 'D3 replacement after reject entered before any further post', 2000)
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('D3 recovered after reject')).catch(() => false), 'D3 replacement drawn after dropped reject', 2000)
      await syncBridge('D3 rejected replacement bridge')
      if (errCalls !== 2) throw new Error(`expected 2 moreMerged calls for rejected drop, got ${errCalls}`)
    } finally {
      release1?.()
      releaseRepl?.()
      releaseErr?.()
      handlers['reviews.moreMerged'] = savedMore
      reviewsOverride = null
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click()).catch(() => {})
    }
  })

  await step('W1 reviews: dropped merged page 1 from another repo redraws empty and error footers', async () => {
    const savedMore = handlers['reviews.moreMerged']
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let releaseB1 = null
    let releaseB2 = null
    try {
      let aTitle = 'W1 repo A empty case'
      reviewsOverride = (input) =>
        rvAnswer([rvItem(input?.repo === repo2 ? 992 : 991, { title: input?.repo === repo2 ? 'W1 repo B item' : aTitle })])
      const callsByRepo = new Map()
      const bump = (r) => callsByRepo.set(r, (callsByRepo.get(r) || 0) + 1)

      // Case 1: repo A has an empty merged page 1
      let onB1
      const b1Entered = new Promise((r) => (onB1 = r))
      const b1Gate = new Promise((r) => (releaseB1 = r))
      handlers['reviews.moreMerged'] = async ({ repo: r, page: pg } = {}) => {
        if (pg !== 1) return { items: [], moreMerged: false }
        bump(r)
        if (r === repo) return { items: [], moreMerged: false }
        onB1()
        await b1Gate
        return { items: [rvItem(993, { state: 'merged', title: 'W1 repo B merged 1' })], moreMerged: false }
      }
      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e, title) => e.textContent.includes(title), aTitle).catch(() => false), 'W1 repo A drawn', 3000)
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('All'))?.click())
      await until(() => page.$eval('.rv-more', (e) => e.textContent.includes('No older merged merge requests')).catch(() => false), 'W1 repo A empty page 1 drawn', 2000)
      const aCalls1 = callsByRepo.get(repo) || 0
      if (aCalls1 !== 1) throw new Error(`expected 1 initial merged call for repo A, got ${aCalls1}`)

      // Switch to repo B with All selected; hold B's page 1
      focusedRepo = repo2
      await refresh()
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'other').catch(() => false), 'W1 switched to repo B', 3000)
      if (!(await page.$eval('.tab.active', (t) => t.textContent.includes('MR / PR')).catch(() => false))) {
        await clickTab('MR / PR')
      }
      await withDeadline(b1Entered, 'W1 repo B page 1 entered (empty case)')

      // Switch back to repo A while B's page 1 is pending -> A's footer shows loading
      focusedRepo = repo
      await refresh()
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'W1 switched back to repo A', 3000)
      await until(() => page.$eval('.reviews', (e, title) => e.textContent.includes(title), aTitle).catch(() => false), 'W1 repo A redrawn', 3000)
      await until(() => page.$eval('.rv-more', (e) => e.textContent.includes('Loading merged')).catch(() => false), 'W1 repo A footer shows loading while B pending', 2000)

      // Release B's held page 1 -> dropped, clears mergedLoading, redraws A's empty footer with no extra request for A
      const mmBefore1 = await moreMergedHandled()
      releaseB1()
      releaseB1 = null
      await waitMoreMergedHandled(mmBefore1 + 1, 'W1 repo B page 1 handled (empty case)')
      await until(() => page.$eval('.rv-more', (e) => e.textContent.includes('No older merged merge requests')).catch(() => false), 'W1 repo A empty footer restored after B settled', 2000)
      if (await page.$eval('.rv-more', (e) => e.textContent.includes('Loading merged'))) {
        throw new Error('W1 repo A empty footer still showed loading')
      }
      await syncBridge('W1 empty case no extra request bridge')
      if ((callsByRepo.get(repo) || 0) !== aCalls1) {
        throw new Error(`expected no further merged request for repo A (empty case), got ${callsByRepo.get(repo)}`)
      }

      // Case 2: repo A has a failed merged page 1 showing error + Try again
      let onB2
      const b2Entered = new Promise((r) => (onB2 = r))
      const b2Gate = new Promise((r) => (releaseB2 = r))
      handlers['reviews.moreMerged'] = async ({ repo: r, page: pg } = {}) => {
        if (pg !== 1) return { items: [], moreMerged: false }
        bump(r)
        if (r === repo) throw new Error('W1 merged page 1 failed')
        onB2()
        await b2Gate
        return { items: [rvItem(994, { state: 'merged', title: 'W1 repo B merged 2' })], moreMerged: false }
      }
      aTitle = 'W1 repo A error case'
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e, title) => e.textContent.includes(title), aTitle).catch(() => false), 'W1 repo A error case drawn', 3000)
      await until(
        () => page.$eval('.rv-more', (e) => e.textContent.includes('W1 merged page 1 failed') && e.textContent.includes('Try again')).catch(() => false),
        'W1 repo A error + Try again drawn',
        2000
      )
      const aCalls2 = callsByRepo.get(repo) || 0

      // Switch to repo B with All selected; hold B's page 1
      focusedRepo = repo2
      await refresh()
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'other').catch(() => false), 'W1 switched to repo B (error case)', 3000)
      await withDeadline(b2Entered, 'W1 repo B page 1 entered (error case)')

      // Switch back to repo A while B's page 1 is pending -> A's footer shows loading and hides Try again
      focusedRepo = repo
      await refresh()
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'W1 switched back to repo A (error case)', 3000)
      await until(() => page.$eval('.reviews', (e, title) => e.textContent.includes(title), aTitle).catch(() => false), 'W1 repo A error case redrawn', 3000)
      await until(() => page.$eval('.rv-more', (e) => e.textContent.includes('Loading merged') && !e.textContent.includes('Try again')).catch(() => false), 'W1 repo A shows loading while B pending (error case)', 2000)

      // Release B's held page 1 -> dropped, redraws A's error + Try again with no extra request for A
      const mmBefore2 = await moreMergedHandled()
      releaseB2()
      releaseB2 = null
      await waitMoreMergedHandled(mmBefore2 + 1, 'W1 repo B page 1 handled (error case)')
      await until(
        () => page.$eval('.rv-more', (e) => e.textContent.includes('W1 merged page 1 failed') && e.textContent.includes('Try again')).catch(() => false),
        'W1 repo A error + Try again restored after B settled',
        2000
      )
      if (await page.$eval('.rv-more', (e) => e.textContent.includes('Loading merged'))) {
        throw new Error('W1 repo A error footer still showed loading')
      }
      await syncBridge('W1 error case no extra request bridge')
      if ((callsByRepo.get(repo) || 0) !== aCalls2) {
        throw new Error(`expected no further merged request for repo A (error case), got ${callsByRepo.get(repo)}`)
      }
    } finally {
      releaseB1?.()
      releaseB2?.()
      handlers['reviews.moreMerged'] = savedMore
      reviewsOverride = null
      if (focusedRepo !== repo) {
        focusedRepo = repo
        await refresh()
        await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'W1 restored repo A', 3000).catch(() => {})
      }
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click()).catch(() => {})
    }
  })

  await step('D4 holds: overlapping host-wide and later search hold use each hold\'s own time', async () => {
    try {
      await clickTab('MR / PR')
      const tHost = Date.now() + 2 * 60_000
      const tSearch = Date.now() + 5 * 60_000
      const [hostFmt, searchFmt] = await page.evaluate(
        (a, b) => [new Date(a).toLocaleTimeString('en'), new Date(b).toLocaleTimeString('en')],
        tHost,
        tSearch
      )
      const wantBoth = `github.test asked Git Control to wait. Requests resume at ${hostFmt}. github.test asked Git Control to pause search requests. Search resumes at ${searchFmt}.`
      reviewsOverride = () =>
        rvAnswer([rvItem(980, { title: 'D4 overlap item' })], {
          cache: { at: Date.now(), interval: 180000, failed: false, fromCache: true },
          holds: [
            { host: 'github.test', until: tHost, scope: 'host' },
            { host: 'github.test', until: tSearch, scope: 'search' }
          ]
        })
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('[data-rv-status] [role="status"]', (e) => e.textContent.includes('github.test')).catch(() => false), 'D4 hold notice shown', 2000)
      const txt = await page.$eval('[data-rv-status] [role="status"]', (e) => e.textContent.trim())
      if (txt !== wantBoth) throw new Error(`expected "${wantBoth}", got "${txt}"`)
      // Input order with search hold first keeps host-wide sentence first, then search sentence
      reviewsOverride = () =>
        rvAnswer([rvItem(981, { title: 'D4 reverse order item' })], {
          cache: { at: Date.now(), interval: 180000, failed: false, fromCache: true },
          holds: [
            { host: 'github.test', until: tSearch, scope: 'search' },
            { host: 'github.test', until: tHost, scope: 'host' }
          ]
        })
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('D4 reverse order item')).catch(() => false), 'D4 reverse order drawn', 2000)
      const revTxt = await page.$eval('[data-rv-status] [role="status"]', (e) => e.textContent.trim())
      if (revTxt !== wantBoth) throw new Error(`reverse order: expected "${wantBoth}", got "${revTxt}"`)
      // Overlapping hold banner wraps without horizontal overflow at sidebar width
      const overflow = await page.$eval('[data-rv-status] .banner', (b) => b.scrollWidth > b.clientWidth + 1)
      if (overflow) throw new Error('D4 hold banner overflowed horizontally at sidebar width')
    } finally {
      reviewsOverride = null
    }
  })

  await step('X1 pipelines: watch catch-up read sets cacheOnly while pipelines.changed does not', async () => {
    const t1 = 1_700_000_200_000
    const t2 = t1 + 10_000
    const calls = []
    await captureWatchIntervals()
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(991, { state: 'passed', title: 'X1 finished row' })], {
          cache: { at: t1, interval: null, failed: false, fromCache: true, stored: true }
        })
      )
      pipeWatchOverride = () => ({ ok: true, at: t1 })
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('X1 finished row')).catch(() => false), 'X1 initial row drawn', 3000)
      await waitPipesHandled(p0 + 1, 'X1 initial list handled')
      await waitWatchHandled(w0 + 1, 'X1 initial watch handled')
      if (calls[0]?.cacheOnly) throw new Error('initial reopen read set cacheOnly: ' + JSON.stringify(calls[0]))

      // Watch answer with newer time triggers a catch-up read with cacheOnly: true
      calls.length = 0
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(991, { state: 'passed', title: 'X1 finished row' })], {
          cache: { at: t2, interval: null, failed: false, fromCache: true, stored: true }
        })
      )
      pipeWatchOverride = () => ({ ok: true, at: t2 })
      if (!(await fireWatchHeartbeat())) throw new Error('no watch interval registered')
      await waitWatchHandled(w0 + 2, 'X1 newer watch handled')
      await waitPipesHandled(p0 + 2, 'X1 watch catch-up read handled')
      if (calls.length !== 1) throw new Error(`expected 1 watch catch-up read, got ${calls.length}`)
      if (calls[0]?.cacheOnly !== true) throw new Error('watch catch-up read did not set cacheOnly: true: ' + JSON.stringify(calls[0]))
      if (calls[0]?.fresh) throw new Error('watch catch-up read set fresh: ' + JSON.stringify(calls[0]))

      // pipelines.changed post triggers a normal read without cacheOnly
      calls.length = 0
      await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
      await waitPipesHandled(p0 + 3, 'X1 pipelines.changed read handled')
      if (calls.length !== 1) throw new Error(`expected 1 pipelines.changed read, got ${calls.length}`)
      if (calls[0]?.cacheOnly) throw new Error('pipelines.changed read unexpectedly set cacheOnly: ' + JSON.stringify(calls[0]))
      if (calls[0]?.fresh) throw new Error('pipelines.changed read unexpectedly set fresh: ' + JSON.stringify(calls[0]))
    } finally {
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  await step('X3 pipelines: running list reloads once on watch known false and not again for same unknown state', async () => {
    const t1 = 1_700_000_220_000
    const t2 = t1 + 10_000
    const calls = []
    await captureWatchIntervals()
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(995, { state: 'running', title: 'X3 running initial' })], {
          cache: { at: t1, interval: 15000, failed: false, fromCache: false, stored: false }
        })
      )
      pipeWatchOverride = () => ({ ok: true, at: null, known: true })
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('X3 running initial')).catch(() => false), 'X3 initial running row drawn', 3000)
      await waitPipesHandled(p0 + 1, 'X3 initial list handled')
      await waitWatchHandled(w0 + 1, 'X3 initial watch handled')
      if (calls.length !== 1) throw new Error(`expected 1 initial read, got ${calls.length}`)

      // Heartbeat while worker knows the list: no extra read
      if (!(await fireWatchHeartbeat())) throw new Error('no watch interval registered')
      await waitWatchHandled(w0 + 2, 'X3 known true heartbeat handled')
      if (calls.length !== 1) throw new Error(`known: true triggered unexpected read: ${calls.length}`)

      // Worker restarted (known: false): panel reads once (normal read, not cacheOnly)
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(995, { state: 'running', title: 'X3 running recovered' })], {
          cache: { at: t2, interval: 15000, failed: false, fromCache: false, stored: false }
        })
      )
      pipeWatchOverride = () => ({ ok: true, at: null, known: false })
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 3, 'X3 first known false handled')
      await waitPipesHandled(p0 + 2, 'X3 recovery read handled')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('X3 running recovered')).catch(() => false), 'X3 recovered row drawn', 3000)
      if (calls.length !== 2) throw new Error(`expected 1 recovery read on known: false, got ${calls.length - 1}`)
      if (calls[1]?.cacheOnly || calls[1]?.fresh) throw new Error('X3 recovery read sent wrong args: ' + JSON.stringify(calls[1]))

      // Second known: false for the same unknown state does not read again
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 4, 'X3 second known false handled')
      if (calls.length !== 2) throw new Error(`repeated known: false triggered extra read: ${calls.length}`)

      // Finished list does not reload on known: false
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(995, { state: 'passed', title: 'X3 finished row' })], {
          cache: { at: t2 + 5000, interval: null, failed: false, fromCache: false, stored: false }
        })
      )
      await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
      await waitPipesHandled(p0 + 3, 'X3 finished list handled')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('X3 finished row')).catch(() => false), 'X3 finished row drawn', 3000)
      pipeWatchOverride = () => ({ ok: true, at: null, known: true })
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 5, 'X3 finished known true handled')
      pipeWatchOverride = () => ({ ok: true, at: null, known: false })
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 6, 'X3 finished known false handled')
      if (calls.length !== 3) throw new Error(`finished list reloaded on known: false: calls=${calls.length}`)
    } finally {
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  // ---------- Whole-branch fixes (P1, P2, P3) ----------
  const detailHandled = () => page.evaluate(() => window.__detailHandled)
  const waitDetailHandled = async (n, label, ms = 5000) => {
    await until(() => detailHandled().then((c) => c >= n), label, ms)
    await syncBridge(label + ' bridge', ms)
  }

  await step('P1 detail: refreshes in place on inbox change, keeps tab, scroll and typed comment, skips unchanged, reads once on hide/show', async () => {
    const savedDetail = handlers['reviews.detail']
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let releaseSlow = null
    let releaseClosed = null
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      const t1 = Math.floor(Date.now() / 1000) - 300
      const t2 = t1 + 60
      const t3 = t2 + 60
      const t4 = t3 + 60
      const t5 = t4 + 60
      const t6 = t5 + 60
      const t7 = t6 + 60
      const t8 = t7 + 60
      const itemUrl = 'https://gitlab.test/team/app/-/merge_requests/980'
      const longBody = Array.from({ length: 40 }, (_, i) => `Description line ${i + 1}`).join('\n\n')
      let currentUpdated = t1
      let detailCalls = 0
      let detailImpl = () =>
        detailOf({
          url: itemUrl,
          title: 'P1 detail MR',
          body: longBody,
          comments: [{ author: 'alice', body: 'First comment', at: t1 }],
          commits: [{ sha: 'aaaa111', subject: 'Initial commit', author: 'dev', at: t1 }]
        })
      handlers['reviews.detail'] = async (input) => {
        detailCalls++
        return await detailImpl(input)
      }
      let rvListCalls = 0
      reviewsOverride = () => (
        rvListCalls++,
        rvAnswer([rvItem(980, { url: itemUrl, title: 'P1 detail MR', updated: currentUpdated, comments: 1 })])
      )

      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('P1 detail MR')).catch(() => false), 'P1 review row drawn', 3000)

      const d0 = await detailHandled()
      await page.evaluate(() => document.querySelector('.review-row')?.click())
      await waitDetailHandled(d0 + 1, 'P1 initial detail handled')
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('First comment')).catch(() => false), 'P1 first comment drawn', 3000)
      if (detailCalls !== 1) throw new Error(`expected 1 initial detail call, got ${detailCalls}`)

      // Mark the open sheet node, scroll it, and open the Comment dialog with typed text
      const scrolled = await page.evaluate(() => {
        window.__p1Sheet = document.querySelector('.sheet.mr-detail')
        const sb = window.__p1Sheet.querySelector('.sheet-body')
        sb.scrollTop = 60
        return sb.scrollTop
      })
      await page.evaluate(() => [...document.querySelectorAll('.sheet .mrd-bar button')].find((b) => b.textContent.trim() === 'Comment')?.click())
      await until(() => page.$('.overlay .dialog textarea').then(Boolean), 'P1 comment dialog opened', 2000)
      await page.evaluate(() => {
        const ta = document.querySelector('.overlay .dialog textarea')
        ta.focus()
        ta.value = 'Draft comment text'
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })

      // 1. Inbox item updated grows + detail gains second comment -> updates in place
      currentUpdated = t2
      detailImpl = () =>
        detailOf({
          url: itemUrl,
          title: 'P1 detail MR',
          body: longBody,
          comments: [
            { author: 'alice', body: 'First comment', at: t1 },
            { author: 'bob', body: 'Second comment', at: t2 }
          ],
          commits: [{ sha: 'aaaa111', subject: 'Initial commit', author: 'dev', at: t1 }]
        })
      const rv1 = await reviewsHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rv1 + 1, 'P1 inbox change 1 handled')
      await waitDetailHandled(d0 + 2, 'P1 detail refreshed on inbox change', 3000)
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Second comment')).catch(() => false), 'P1 second comment drawn', 3000)
      const after1 = await page.evaluate(() => ({
        sameSheet: document.querySelector('.sheet.mr-detail') === window.__p1Sheet,
        tab: document.querySelector('.sheet.mr-detail .mrd-tab.on')?.textContent.trim() || '',
        scrollTop: document.querySelector('.sheet.mr-detail .sheet-body')?.scrollTop ?? -1,
        typed: document.querySelector('.overlay .dialog textarea')?.value ?? null
      }))
      if (!after1.sameSheet) throw new Error('sheet was closed and reopened instead of updated in place')
      if (!after1.tab.startsWith('Overview')) throw new Error('expected Overview tab to stay selected, got: ' + after1.tab)
      if (scrolled > 0 && Math.abs(after1.scrollTop - scrolled) > 2) throw new Error(`scroll position lost: before=${scrolled}, after=${after1.scrollTop}`)
      if (after1.typed !== 'Draft comment text') throw new Error('typed comment text lost: ' + JSON.stringify(after1.typed))

      // Close comment dialog, switch to Commits tab, verify tab stays selected on next update
      await page.evaluate(() => [...document.querySelectorAll('.overlay .dialog button')].find((b) => b.textContent.trim() === 'Cancel')?.click())
      await until(() => page.$('.overlay').then((e) => !e), 'P1 comment dialog closed', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.sheet.mr-detail .mrd-tab')].find((b) => b.textContent.includes('Commits'))?.click())
      await until(() => page.$eval('.sheet.mr-detail .mrd-tab.on', (b) => b.textContent.includes('Commits')).catch(() => false), 'P1 on Commits tab', 2000)

      currentUpdated = t3
      detailImpl = () =>
        detailOf({
          url: itemUrl,
          title: 'P1 detail MR',
          body: longBody,
          comments: [
            { author: 'alice', body: 'First comment', at: t1 },
            { author: 'bob', body: 'Second comment', at: t2 }
          ],
          commits: [
            { sha: 'aaaa111', subject: 'Initial commit', author: 'dev', at: t1 },
            { sha: 'bbbb222', subject: 'Second commit', author: 'dev', at: t3 }
          ]
        })
      const rv2 = await reviewsHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rv2 + 1, 'P1 inbox change 2 handled')
      await waitDetailHandled(d0 + 3, 'P1 detail refreshed on Commits tab', 3000)
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Second commit')).catch(() => false), 'P1 second commit drawn', 3000)
      const commitsTab = await page.$eval('.sheet.mr-detail .mrd-tab.on', (b) => b.textContent.trim())
      if (!commitsTab.startsWith('Commits')) throw new Error('Commits tab lost selection: ' + commitsTab)

      // 2. Two unchanged inbox answers must trigger zero extra reviews.detail requests
      const beforeUnchanged = detailCalls
      const rv3 = await reviewsHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rv3 + 1, 'P1 unchanged inbox 1 handled')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rv3 + 2, 'P1 unchanged inbox 2 handled')
      if (detailCalls !== beforeUnchanged) throw new Error(`unchanged inbox triggered ${detailCalls - beforeUnchanged} extra detail request(s)`)

      // 3. Failed refresh keeps shown content and retries on next signal
      currentUpdated = t4
      detailImpl = () => {
        throw new Error('P1 transient detail failure')
      }
      const rv4 = await reviewsHandled()
      const dFail = await detailHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rv4 + 1, 'P1 inbox for failed detail handled')
      await waitDetailHandled(dFail + 1, 'P1 failed detail settled')
      if (!(await page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Second commit')))) {
        throw new Error('failed detail refresh wiped shown content')
      }
      detailImpl = () =>
        detailOf({
          url: itemUrl,
          title: 'P1 detail MR',
          body: longBody,
          comments: [{ author: 'alice', body: 'First comment', at: t1 }],
          commits: [
            { sha: 'aaaa111', subject: 'Initial commit', author: 'dev', at: t1 },
            { sha: 'bbbb222', subject: 'Second commit', author: 'dev', at: t3 },
            { sha: 'cccc333', subject: 'Recovered commit', author: 'dev', at: t4 }
          ]
        })
      const rv5 = await reviewsHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rv5 + 1, 'P1 retry inbox handled')
      await waitDetailHandled(dFail + 2, 'P1 retry detail settled')
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Recovered commit')).catch(() => false), 'P1 recovered commit drawn', 3000)

      // 4. Older answer never replaces a newer one
      let onSlowEntered
      const slowEntered = new Promise((r) => (onSlowEntered = r))
      const slowGate = new Promise((r) => (releaseSlow = r))
      let slowPhase = 0
      currentUpdated = t5
      detailImpl = async () => {
        const n = ++slowPhase
        if (n === 1) {
          onSlowEntered()
          await slowGate
          return detailOf({
            url: itemUrl,
            title: 'P1 detail MR',
            body: longBody,
            commits: [{ sha: 'dead555', subject: 'Stale v5 commit', author: 'dev', at: t5 }]
          })
        }
        return detailOf({
          url: itemUrl,
          title: 'P1 detail MR',
          body: longBody,
          commits: [{ sha: 'beef666', subject: 'Newer v6 commit', author: 'dev', at: t6 }]
        })
      }
      const dRace = await detailHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await withDeadline(slowEntered, 'P1 slow v5 entered')
      // Trigger an overlapping newer detail read via hide/show while v5 is still held
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('P1 race hide sync')
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitDetailHandled(dRace + 1, 'P1 newer v6 handled')
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Newer v6 commit')).catch(() => false), 'P1 newer v6 drawn', 3000)
      releaseSlow()
      releaseSlow = null
      await waitDetailHandled(dRace + 2, 'P1 stale v5 settled')
      const raceText = await page.$eval('.sheet.mr-detail', (e) => e.textContent)
      if (!raceText.includes('Newer v6 commit') || raceText.includes('Stale v5 commit')) {
        throw new Error('older detail answer replaced newer one: ' + raceText)
      }

      // 5. Hide and show: no reviews.list or reviews.detail read while hidden, exactly one of each on show
      detailImpl = () =>
        detailOf({
          url: itemUrl,
          title: 'P1 detail MR',
          body: longBody,
          commits: [{ sha: 'cafe777', subject: 'After show commit', author: 'dev', at: t5 }]
        })
      const callsBeforeHide = detailCalls
      const dBeforeHide = await detailHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('P1 hidden bridge sync')
      const rvBeforeHiddenPost = rvListCalls
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await syncBridge('P1 hidden reviews.changed bridge sync')
      if (rvListCalls !== rvBeforeHiddenPost) {
        throw new Error(`hidden panel triggered ${rvListCalls - rvBeforeHiddenPost} reviews.list request(s)`)
      }
      if (detailCalls !== callsBeforeHide) {
        throw new Error(`hidden panel triggered ${detailCalls - callsBeforeHide} detail request(s)`)
      }
      const rvShowBefore = await reviewsHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitReviewsHandled(rvShowBefore + 1, 'P1 show reviews.list handled', 3000)
      await waitDetailHandled(dBeforeHide + 1, 'P1 show detail handled', 3000)
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('After show commit')).catch(() => false), 'P1 after show commit drawn', 3000)
      if (rvListCalls !== rvBeforeHiddenPost + 1) {
        throw new Error(`expected exactly 1 reviews.list request on show, got ${rvListCalls - rvBeforeHiddenPost}`)
      }
      if (detailCalls !== callsBeforeHide + 1) {
        throw new Error(`expected exactly 1 detail request on show, got ${detailCalls - callsBeforeHide}`)
      }

      // Hide and show with unchanged inbox: still exactly one reviews.list and one reviews.detail
      const callsBeforeHide2 = detailCalls
      const dBeforeHide2 = await detailHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('P1 second hidden bridge sync')
      const rvBeforeHide2 = rvListCalls
      const rvShow2Before = await reviewsHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitReviewsHandled(rvShow2Before + 1, 'P1 second show reviews.list handled', 3000)
      await waitDetailHandled(dBeforeHide2 + 1, 'P1 second show detail handled', 3000)
      if (rvListCalls !== rvBeforeHide2 + 1) {
        throw new Error(`expected exactly 1 reviews.list on unchanged hide/show, got ${rvListCalls - rvBeforeHide2}`)
      }
      if (detailCalls !== callsBeforeHide2 + 1) {
        throw new Error(`expected exactly 1 detail request on unchanged hide/show, got ${detailCalls - callsBeforeHide2}`)
      }

      // 6. Sheet closed while a refresh is in flight is not touched
      let onClosedEntered
      const closedEntered = new Promise((r) => (onClosedEntered = r))
      const closedGate = new Promise((r) => (releaseClosed = r))
      currentUpdated = t8
      detailImpl = async () => {
        onClosedEntered()
        await closedGate
        return detailOf({
          url: itemUrl,
          title: 'P1 detail MR',
          body: longBody,
          commits: [{ sha: 'face888', subject: 'After close commit', author: 'dev', at: t8 }]
        })
      }
      const dClose = await detailHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await withDeadline(closedEntered, 'P1 in-flight before close entered')
      await closeSheets()
      await until(() => page.$('.sheet.mr-detail').then((e) => !e), 'P1 sheet closed', 2000)
      releaseClosed()
      releaseClosed = null
      await waitDetailHandled(dClose + 1, 'P1 closed-sheet response settled')
      if (await page.$('.sheet.mr-detail')) throw new Error('closed detail sheet was reopened')
    } finally {
      releaseSlow?.()
      releaseClosed?.()
      handlers['reviews.detail'] = savedDetail
      reviewsOverride = null
      await page.evaluate(() => {
        delete document.visibilityState
        document.dispatchEvent(new Event('visibilitychange'))
        delete window.__p1Sheet
      }).catch(() => {})
      await closeSheets().catch(() => {})
    }
  })

  await step('P2a reviews: reopen after account switch asks worker without fresh and never shows previous account rows', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let releaseB = null
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      reviewsOverride = () =>
        rvAnswer([rvItem(981, { title: 'Account A secret MR' })], {
          cache: { at: Date.now() - 10_000, interval: 180000, failed: false, fromCache: true }
        })
      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Account A secret MR')).catch(() => false), 'P2a Account A drawn', 3000)
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'P2a back on Changes')

      const calls = []
      let onEnteredB
      const enteredB = new Promise((r) => (onEnteredB = r))
      const gateB = new Promise((r) => (releaseB = r))
      reviewsOverride = async (input) => {
        calls.push(input)
        onEnteredB()
        await gateB
        return rvAnswer([rvItem(982, { title: 'Account B MR 982' })], {
          cache: { at: Date.now(), interval: 180000, failed: false, fromCache: false }
        })
      }
      await page.evaluate(() => {
        window.__p2SawA = false
        window.__p2SawRows = false
        const main = document.querySelector('#main')
        const inspect = () => {
          if (main.textContent.includes('Account A secret MR')) window.__p2SawA = true
          if (main.querySelector('.review-row')) window.__p2SawRows = true
        }
        window.__p2Obs = new MutationObserver(inspect)
        window.__p2Obs.observe(main, { childList: true, subtree: true, characterData: true })
      })
      await clickTab('MR / PR')
      await withDeadline(enteredB, 'P2a worker asked on return to MR / PR', 3000)
      if (calls.some((c) => c?.fresh)) throw new Error('reopen read set fresh: ' + JSON.stringify(calls))
      await until(() => page.$('#main .skeleton-list').then(Boolean), 'P2a skeleton shown while Account B held', 2000)
      const whileHeld = await page.evaluate(() => {
        window.__p2Obs?.disconnect()
        return {
          sawA: window.__p2SawA || document.querySelector('#main').textContent.includes('Account A secret MR'),
          sawRows: window.__p2SawRows || document.querySelectorAll('#main .review-row').length > 0
        }
      })
      if (whileHeld.sawA || whileHeld.sawRows) {
        throw new Error('earlier account rows appeared while new answer was held: ' + JSON.stringify(whileHeld))
      }
      releaseB()
      releaseB = null
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Account B MR 982')).catch(() => false), 'P2a Account B drawn', 3000)
      if (await page.$eval('#main', (e) => e.textContent.includes('Account A secret MR'))) {
        throw new Error('Account A row stayed after Account B arrived')
      }

      // Fast cached reopen: draws worker cached answer with no loading state and without fresh
      const fastCalls = []
      reviewsOverride = (input) => (
        fastCalls.push(input),
        rvAnswer([rvItem(982, { title: 'Account B MR 982' })], {
          cache: { at: Date.now(), interval: 180000, failed: false, fromCache: true }
        })
      )
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'P2a on Changes before cached reopen')
      const fast = await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            let sawSkeleton = false
            const main = document.querySelector('#main')
            const check = () => {
              if (main.querySelector('.skeleton-list')) sawSkeleton = true
              if (main.querySelector('.reviews') && main.textContent.includes('Account B MR 982')) {
                obs.disconnect()
                clearTimeout(timer)
                resolve({ elapsed: performance.now() - t0, sawSkeleton })
              }
            }
            const obs = new MutationObserver(check)
            obs.observe(main, { childList: true, subtree: true })
            const timer = setTimeout(() => {
              obs.disconnect()
              reject(new Error('timed out waiting for P2a fast cached reopen'))
            }, 3000)
            const t0 = performance.now()
            ;[...document.querySelectorAll('.tab')].find((t) => t.textContent.includes('MR / PR')).click()
            check()
          })
      )
      if (fast.sawSkeleton) throw new Error('loading state shown on cached reopen of MR / PR')
      if (fast.elapsed > 300) throw new Error(`cached reopen took ${Math.round(fast.elapsed)}ms (> 300ms)`)
      if (fastCalls.length !== 1) throw new Error(`expected 1 worker read on cached reopen, got ${fastCalls.length}`)
      if (fastCalls[0]?.fresh) throw new Error('cached reopen set fresh: ' + JSON.stringify(fastCalls[0]))

      // Staying on the tab reuses kept rows without asking the worker again
      await page.evaluate(() => [...document.querySelectorAll('.rv-who button')].find((b) => b.textContent.includes('For me'))?.click())
      await syncBridge('P2a in-tab filter bridge sync')
      await page.evaluate(() => [...document.querySelectorAll('.rv-who button')].find((b) => b.textContent.includes('Everyone'))?.click())
      await syncBridge('P2a in-tab filter reset bridge sync')
      if (fastCalls.length !== 1) throw new Error(`in-tab filter triggered extra worker read(s): ${fastCalls.length}`)
    } finally {
      releaseB?.()
      await page.evaluate(() => window.__p2Obs?.disconnect()).catch(() => {})
      reviewsOverride = null
    }
  })

  await step('P2b reviews: badge matches current machine and stays across same-machine repo switch', async () => {
    const LOC = locator('remote-p2', repo)
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let releaseSame = null
    let releaseRemote = null
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'on Changes')
      const localItems = [
        rvItem(985, { roles: ['review'] }),
        rvItem(986, { roles: ['mine'] }),
        rvItem(987, { roles: ['repo'] })
      ]
      reviewsOverride = () => rvAnswer(localItems)
      const r0 = await reviewsHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(r0 + 1, 'P2b local inbox handled')
      await until(() => page.$eval('.badge.tb-reviews', (b) => b.textContent.trim() === '3' && b.classList.contains('hot')).catch(() => false), 'P2b local badge shows 3 hot', 2000)

      // 1. Same-machine repository switch keeps the badge while the new repo loads
      let onSameEntered
      const sameEntered = new Promise((r) => (onSameEntered = r))
      const sameGate = new Promise((r) => (releaseSame = r))
      reviewsOverride = async () => {
        onSameEntered()
        await sameGate
        return rvAnswer(localItems)
      }
      focusedRepo = repo2
      await refresh()
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'other').catch(() => false), 'P2b switched to repo2', 4000)
      await withDeadline(sameEntered, 'P2b repo2 reviews.list entered', 3000)
      const badgeSame = await page.$eval('.badge.tb-reviews', (b) => ({ text: b.textContent.trim(), hot: b.classList.contains('hot') })).catch(() => null)
      if (!badgeSame || badgeSame.text !== '3' || !badgeSame.hot) {
        throw new Error('same-machine switch cleared or changed the badge: ' + JSON.stringify(badgeSame))
      }
      releaseSame()
      releaseSame = null
      await syncBridge('P2b same-machine release sync')

      // Switch back to repo
      reviewsOverride = () => rvAnswer(localItems)
      focusedRepo = repo
      await refresh()
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'P2b back to app', 4000)
      await until(() => page.$eval('.badge.tb-reviews', (b) => b.textContent.trim() === '3').catch(() => false), 'P2b local badge 3 again', 2000)

      // 2. Switch to another machine (ssh://...): badge drops while loading and stays empty if load fails
      let onRemoteEntered
      const remoteEntered = new Promise((r) => (onRemoteEntered = r))
      const remoteGate = new Promise((r) => (releaseRemote = r))
      let failRemote = true
      reviewsOverride = async () => {
        onRemoteEntered()
        await remoteGate
        if (failRemote) throw new Error('remote machine offline')
        return rvAnswer([rvItem(988, { roles: ['mine'] })])
      }
      handlers['repo.resolve'] = async () => ({ focused: LOC, workspaces: [{ name: 'main', branch: 'main', path: LOC, repoName: 'app', main: true }] })
      rewrite = { from: LOC, to: repo }
      const rBeforeRemote = await reviewsHandled()
      await refresh()
      await withDeadline(remoteEntered, 'P2b remote reviews.list entered', 4000)
      const badgeWhileRemoteLoads = await page.$eval('.badge.tb-reviews', (b) => b.textContent.trim()).catch(() => null)
      if (badgeWhileRemoteLoads !== null) {
        throw new Error(`earlier machine badge stayed while remote loads: ${badgeWhileRemoteLoads}`)
      }
      releaseRemote()
      releaseRemote = null
      await waitReviewsHandled(rBeforeRemote + 1, 'P2b failed remote reviews handled')
      const badgeAfterRemoteFail = await page.$eval('.badge.tb-reviews', (b) => b.textContent.trim()).catch(() => null)
      if (badgeAfterRemoteFail !== null) {
        throw new Error(`earlier machine badge stayed after remote load failed: ${badgeAfterRemoteFail}`)
      }

      // When remote inbox later arrives, badge shows the remote machine's count
      reviewsOverride = () => rvAnswer([rvItem(988, { roles: ['mine'] })])
      await page.evaluate(() => window.__post('reviews.changed', { host: 'remote-p2' }))
      await until(() => page.$eval('.badge.tb-reviews', (b) => b.textContent.trim() === '1' && !b.classList.contains('hot')).catch(() => false), 'P2b remote badge shows 1', 2000)
    } finally {
      releaseSame?.()
      releaseRemote?.()
      rewrite = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      reviewsOverride = null
      await page.evaluate(() => localStorage.clear()).catch(() => {})
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'P2b restored local app', 5000).catch(() => {})
    }
  })

  await step('P3 hidden panel: pipelines.changed and cache.cleared clear state without reading, then show reads once', async () => {
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      const pipeCalls = []
      const rvCalls = []
      pipelinesOverride = (input) => (
        pipeCalls.push(input?.args),
        pipeAnswer([pipeItem(991, { title: 'P3 pipe initial' })])
      )
      pipeWatchOverride = () => ({ ok: true, at: null })
      reviewsOverride = (input) => (
        rvCalls.push(input),
        rvAnswer([rvItem(991, { title: 'P3 review initial' })])
      )

      // 1. Pipelines tab hidden: pipelines.changed sends nothing; show reads once
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('P3 pipe initial')).catch(() => false), 'P3 initial pipe drawn', 3000)
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('P3 hide 1 bridge sync')
      pipeCalls.length = 0
      rvCalls.length = 0
      pipelinesOverride = (input) => (
        pipeCalls.push(input?.args),
        pipeAnswer([pipeItem(992, { title: 'P3 pipe after changed' })])
      )
      await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
      await syncBridge('P3 hidden pipelines.changed sync')
      if (pipeCalls.length !== 0) throw new Error(`hidden pipelines.changed sent ${pipeCalls.length} pipelines request(s)`)
      const p0 = await pipesHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitPipesHandled(p0 + 1, 'P3 show after pipelines.changed handled', 3000)
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('P3 pipe after changed')).catch(() => false), 'P3 pipe after changed drawn', 3000)
      if (pipeCalls.length !== 1) throw new Error(`expected 1 pipelines request on show after pipelines.changed, got ${pipeCalls.length}`)

      // 2. Pipelines tab hidden: cache.cleared sends nothing; show reads once
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('P3 hide 2 bridge sync')
      pipeCalls.length = 0
      rvCalls.length = 0
      pipelinesOverride = (input) => (
        pipeCalls.push(input?.args),
        pipeAnswer([pipeItem(993, { title: 'P3 pipe after clear' })])
      )
      reviewsOverride = (input) => (
        rvCalls.push(input),
        rvAnswer([rvItem(993, { title: 'P3 review after clear' })])
      )
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await syncBridge('P3 hidden cache.cleared on Pipelines sync')
      if (pipeCalls.length !== 0 || rvCalls.length !== 0) {
        throw new Error(`hidden cache.cleared on Pipelines sent requests: pipes=${pipeCalls.length}, reviews=${rvCalls.length}`)
      }
      const p1 = await pipesHandled()
      const r1 = await reviewsHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitPipesHandled(p1 + 1, 'P3 show pipes after clear handled', 3000)
      await waitReviewsHandled(r1 + 1, 'P3 show badge after clear handled', 3000)
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('P3 pipe after clear')).catch(() => false), 'P3 pipe after clear drawn', 3000)
      if (pipeCalls.length !== 1) throw new Error(`expected 1 pipelines request on show after cache.cleared, got ${pipeCalls.length}`)
      if (rvCalls.length !== 1) throw new Error(`expected 1 reviews request on show after cache.cleared on Pipelines, got ${rvCalls.length}`)

      // 3. MR / PR tab hidden: cache.cleared sends nothing; show reads once
      await clickTab('MR / PR')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('P3 review after clear')).catch(() => false), 'P3 review drawn', 3000)
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('P3 hide 3 bridge sync')
      pipeCalls.length = 0
      rvCalls.length = 0
      reviewsOverride = (input) => (
        rvCalls.push(input),
        rvAnswer([rvItem(994, { title: 'P3 review after MR clear' })])
      )
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await syncBridge('P3 hidden cache.cleared on MR / PR sync')
      if (rvCalls.length !== 0 || pipeCalls.length !== 0) {
        throw new Error(`hidden cache.cleared on MR / PR sent requests: reviews=${rvCalls.length}, pipes=${pipeCalls.length}`)
      }
      const r2 = await reviewsHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitReviewsHandled(r2 + 1, 'P3 show MR / PR after clear handled', 3000)
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('P3 review after MR clear')).catch(() => false), 'P3 MR review after clear drawn', 3000)
      if (rvCalls.length !== 1) throw new Error(`expected 1 reviews request on show after cache.cleared on MR / PR, got ${rvCalls.length}`)

      // 4. Changes tab hidden: cache.cleared sends nothing; show reads badge once
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'P3 on Changes')
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('P3 hide 4 bridge sync')
      rvCalls.length = 0
      pipeCalls.length = 0
      reviewsOverride = (input) => (
        rvCalls.push(input),
        rvAnswer([rvItem(995), rvItem(996)])
      )
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await syncBridge('P3 hidden cache.cleared on Changes sync')
      if (rvCalls.length !== 0 || pipeCalls.length !== 0) {
        throw new Error(`hidden cache.cleared on Changes sent requests: reviews=${rvCalls.length}, pipes=${pipeCalls.length}`)
      }
      const r3 = await reviewsHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitReviewsHandled(r3 + 1, 'P3 show Changes after clear handled', 3000)
      await until(() => page.$eval('.badge.tb-reviews', (b) => b.textContent.trim() === '2').catch(() => false), 'P3 badge reloaded to 2 on show', 2000)
      if (rvCalls.length !== 1) throw new Error(`expected 1 reviews request on show after cache.cleared on Changes, got ${rvCalls.length}`)
    } finally {
      pipelinesOverride = null
      pipeWatchOverride = null
      reviewsOverride = null
      await page.evaluate(() => {
        delete document.visibilityState
        document.dispatchEvent(new Event('visibilitychange'))
      }).catch(() => {})
    }
  })

  // ---------- Whole-branch review fixes (Q5, Q1, Q3, Q8, Q4) ----------
  await step('Q5 detail: inbox update arriving during an in-flight detail read triggers one follow-up read after it settles', async () => {
    const savedDetail = handlers['reviews.detail']
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let releaseT1 = null
    let releaseT2 = null
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      const t0 = Math.floor(Date.now() / 1000) - 300
      const t1 = t0 + 60
      const t2 = t1 + 60
      const t3 = t2 + 60
      const t4 = t3 + 60
      const itemUrl = 'https://gitlab.test/team/app/-/merge_requests/985'
      let currentUpdated = t1
      let detailCalls = 0
      let detailImpl = () =>
        detailOf({
          url: itemUrl,
          title: 'Q5 detail MR',
          comments: [{ author: 'alice', body: 'Initial comment', at: t1 }]
        })
      handlers['reviews.detail'] = async (input) => {
        detailCalls++
        return await detailImpl(input)
      }
      reviewsOverride = () => rvAnswer([rvItem(985, { url: itemUrl, title: 'Q5 detail MR', updated: currentUpdated })])

      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Q5 detail MR')).catch(() => false), 'Q5 row drawn', 3000)

      const d0 = await detailHandled()
      await page.evaluate(() => document.querySelector('.review-row')?.click())
      await waitDetailHandled(d0 + 1, 'Q5 initial detail handled')
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Initial comment')).catch(() => false), 'Q5 initial comment drawn', 3000)

      // Hold a show-triggered detail answer (started for T1) while inbox advances to T2
      let onT1Entered
      const t1Entered = new Promise((r) => (onT1Entered = r))
      const t1Gate = new Promise((r) => (releaseT1 = r))
      let phase = 0
      detailImpl = async () => {
        const n = ++phase
        if (n === 1) {
          onT1Entered()
          await t1Gate
          return detailOf({
            url: itemUrl,
            title: 'Q5 detail MR',
            comments: [{ author: 'alice', body: 'Comment at T1', at: t1 }]
          })
        }
        return detailOf({
          url: itemUrl,
          title: 'Q5 detail MR',
          comments: [
            { author: 'alice', body: 'Comment at T1', at: t1 },
            { author: 'bob', body: 'Comment at T2', at: t2 }
          ]
        })
      }
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('Q5 hide sync')
      detailCalls = 0
      const dShow = await detailHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await withDeadline(t1Entered, 'Q5 held T1 detail entered', 3000)
      currentUpdated = t2
      const rvT2 = await reviewsHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rvT2 + 1, 'Q5 T2 inbox handled while T1 in flight')
      if (detailCalls !== 1) throw new Error(`expected 1 in-flight detail before T1 settles, got ${detailCalls}`)
      releaseT1()
      releaseT1 = null
      await waitDetailHandled(dShow + 2, 'Q5 follow-up detail for T2 handled after T1 settled', 3000)
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Comment at T2')).catch(() => false), 'Q5 second comment drawn', 3000)
      if (detailCalls !== 2) throw new Error(`expected exactly 2 detail calls (T1 + one follow-up for T2), got ${detailCalls}`)

      // Two inbox updates (T3 and T4) during an in-flight read coalesce into one follow-up after it settles
      let onT2Entered
      const t2Entered = new Promise((r) => (onT2Entered = r))
      const t2Gate = new Promise((r) => (releaseT2 = r))
      let phase2 = 0
      detailCalls = 0
      detailImpl = async () => {
        const n = ++phase2
        if (n === 1) {
          onT2Entered()
          await t2Gate
          return detailOf({
            url: itemUrl,
            title: 'Q5 detail MR',
            comments: [{ author: 'alice', body: 'Comment at T3', at: t3 }]
          })
        }
        return detailOf({
          url: itemUrl,
          title: 'Q5 detail MR',
          comments: [
            { author: 'alice', body: 'Comment at T3', at: t3 },
            { author: 'carol', body: 'Comment at T4', at: t4 }
          ]
        })
      }
      const dCoal = await detailHandled()
      currentUpdated = t3
      const rvT3 = await reviewsHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rvT3 + 1, 'Q5 T3 inbox handled')
      await withDeadline(t2Entered, 'Q5 T3 detail entered', 3000)
      currentUpdated = t4
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rvT3 + 2, 'Q5 T4 inbox handled while T3 in flight')
      if (detailCalls !== 1) throw new Error(`expected T4 follow-up to wait for T3 to settle, got ${detailCalls} calls`)
      releaseT2()
      releaseT2 = null
      await waitDetailHandled(dCoal + 2, 'Q5 coalesced follow-up for T4 settled', 3000)
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Comment at T4')).catch(() => false), 'Q5 T4 comment drawn', 3000)
      if (detailCalls !== 2) throw new Error(`expected 2 detail calls total (T3 + one follow-up for T4), got ${detailCalls}`)
    } finally {
      releaseT1?.()
      releaseT2?.()
      handlers['reviews.detail'] = savedDetail
      reviewsOverride = null
      await page.evaluate(() => {
        delete document.visibilityState
        document.dispatchEvent(new Event('visibilitychange'))
      }).catch(() => {})
      await closeSheets().catch(() => {})
    }
  })

  await step('Q1a detail: merge confirmation holds redraws and aborts with notice when head commit or target changes', async () => {
    const savedDetail = handlers['reviews.detail']
    const savedAct = handlers['reviews.act']
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      const t1 = Math.floor(Date.now() / 1000) - 240
      const t2 = t1 + 60
      const t3 = t2 + 60
      const itemUrl = 'https://gitlab.test/team/app/-/merge_requests/986'
      let currentUpdated = t1
      let actCalls = 0
      let detailState = detailOf({
        url: itemUrl,
        title: 'Q1a confirm MR',
        headSha: 'aaa1111dead',
        target: 'main',
        comments: [{ author: 'alice', body: 'Before confirm', at: t1 }],
        merge: { ready: true, canAuto: false, ci: 'passed' }
      })
      handlers['reviews.detail'] = async () => detailState
      handlers['reviews.act'] = async () => (actCalls++, { state: 'merged' })
      reviewsOverride = () => rvAnswer([rvItem(986, { url: itemUrl, title: 'Q1a confirm MR', updated: currentUpdated })])

      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Q1a confirm MR')).catch(() => false), 'Q1a row drawn', 3000)

      const d0 = await detailHandled()
      await page.evaluate(() => document.querySelector('.review-row')?.click())
      await waitDetailHandled(d0 + 1, 'Q1a initial detail handled')
      await until(() => page.$('.sheet.mr-detail .mrw-merge-btn').then(Boolean), 'Q1a merge button shown', 3000)

      // Open merge confirmation, then deliver a detail update changing headSha
      await page.evaluate(() => document.querySelector('.sheet.mr-detail .mrw-merge-btn')?.click())
      await until(() => page.$('.overlay .dialog button[type="submit"]').then(Boolean), 'Q1a merge confirm opened', 2000)

      currentUpdated = t2
      detailState = detailOf({
        url: itemUrl,
        title: 'Q1a confirm MR',
        headSha: 'bbb2222beef',
        target: 'main',
        comments: [
          { author: 'alice', body: 'Before confirm', at: t1 },
          { author: 'bob', body: 'Head changed comment', at: t2 }
        ],
        merge: { ready: true, canAuto: false, ci: 'passed' }
      })
      const d1 = await detailHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitDetailHandled(d1 + 1, 'Q1a detail arrived during confirmation', 3000)
      if (await page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Head changed comment'))) {
        throw new Error('detail redrew while merge confirmation was open')
      }

      // Accept confirmation: must NOT call reviews.act, must tell the user, and must apply the held detail
      await page.evaluate(() => document.querySelector('.overlay .dialog button[type="submit"]')?.click())
      await until(() => page.$('.overlay').then((e) => !e), 'Q1a confirm closed', 2000)
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Head changed comment')).catch(() => false), 'Q1a held detail applied after confirm', 3000)
      await until(() => page.$eval('#toasts', (e) => /changed/i.test(e.textContent)).catch(() => false), 'Q1a changed notice shown', 2000)
      await syncBridge('Q1a post-confirm headSha sync')
      if (actCalls !== 0) throw new Error(`merge was submitted after headSha changed: actCalls=${actCalls}`)

      // Also when target branch changes while confirmation is open
      await page.evaluate(() => document.querySelector('#toasts')?.replaceChildren())
      await page.evaluate(() => document.querySelector('.sheet.mr-detail .mrw-merge-btn')?.click())
      await until(() => page.$('.overlay .dialog button[type="submit"]').then(Boolean), 'Q1a second confirm opened', 2000)

      currentUpdated = t3
      detailState = detailOf({
        url: itemUrl,
        title: 'Q1a confirm MR',
        headSha: 'bbb2222beef',
        target: 'release',
        comments: [
          { author: 'alice', body: 'Before confirm', at: t1 },
          { author: 'bob', body: 'Target changed comment', at: t3 }
        ],
        merge: { ready: true, canAuto: false, ci: 'passed' }
      })
      const d2 = await detailHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitDetailHandled(d2 + 1, 'Q1a target-change detail arrived', 3000)
      await page.evaluate(() => document.querySelector('.overlay .dialog button[type="submit"]')?.click())
      await until(() => page.$('.overlay').then((e) => !e), 'Q1a second confirm closed', 2000)
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Target changed comment') && e.textContent.includes('release')).catch(() => false), 'Q1a target update applied', 3000)
      await until(() => page.$eval('#toasts', (e) => /changed/i.test(e.textContent)).catch(() => false), 'Q1a target changed notice shown', 2000)
      await syncBridge('Q1a post-confirm target sync')
      if (actCalls !== 0) throw new Error(`merge was submitted after target changed: actCalls=${actCalls}`)
    } finally {
      handlers['reviews.detail'] = savedDetail
      handlers['reviews.act'] = savedAct
      reviewsOverride = null
      await closeSheets().catch(() => {})
    }
  })

  await step('Q1b detail: submitting action holds redraws, blocks duplicate submit, and refreshes original sheet without closing sub-sheet', async () => {
    const savedDetail = handlers['reviews.detail']
    const savedAct = handlers['reviews.act']
    const savedDiff = handlers['reviews.diff']
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let releaseAct = null
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      const t1 = Math.floor(Date.now() / 1000) - 240
      const t2 = t1 + 60
      const itemUrl = 'https://gitlab.test/team/app/-/merge_requests/987'
      let currentUpdated = t1
      let actCalls = 0
      let onActEntered
      const actEntered = new Promise((r) => (onActEntered = r))
      const actGate = new Promise((r) => (releaseAct = r))
      let detailState = detailOf({
        url: itemUrl,
        title: 'Q1b action MR',
        canApprove: true,
        myApproved: false,
        canUnapprove: false,
        comments: [{ author: 'alice', body: 'Before approve', at: t1 }],
        merge: { ready: false, canAuto: false, ci: 'passed', reason: 'Needs approval' }
      })
      handlers['reviews.detail'] = async () => detailState
      handlers['reviews.diff'] = async () => ({ diff: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n' })
      handlers['reviews.act'] = async () => {
        actCalls++
        onActEntered()
        await actGate
        return { state: 'open' }
      }
      reviewsOverride = () => rvAnswer([rvItem(987, { url: itemUrl, title: 'Q1b action MR', updated: currentUpdated })])

      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Q1b action MR')).catch(() => false), 'Q1b row drawn', 3000)

      const d0 = await detailHandled()
      await page.evaluate(() => document.querySelector('.review-row')?.click())
      await waitDetailHandled(d0 + 1, 'Q1b initial detail handled')
      await until(() => page.$('.sheet.mr-detail .mrw-approve').then(Boolean), 'Q1b approve button shown', 3000)

      // Start submitting Approve
      await page.evaluate(() => document.querySelector('.sheet.mr-detail .mrw-approve')?.click())
      await withDeadline(actEntered, 'Q1b approve submitted', 3000)

      // While action is submitting, deliver an inbox change -> redraw must be held back so button stays disabled
      currentUpdated = t2
      detailState = detailOf({
        url: itemUrl,
        title: 'Q1b action MR',
        canApprove: true,
        myApproved: false,
        canUnapprove: false,
        comments: [
          { author: 'alice', body: 'Before approve', at: t1 },
          { author: 'bob', body: 'Mid-submit comment', at: t2 }
        ],
        merge: { ready: false, canAuto: false, ci: 'passed', reason: 'Needs approval' }
      })
      const dMid = await detailHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitDetailHandled(dMid + 1, 'Q1b mid-submit detail settled', 3000)
      const midState = await page.evaluate(() => ({
        disabled: Boolean(document.querySelector('.sheet.mr-detail .mrw-approve')?.disabled),
        redrew: document.querySelector('.sheet.mr-detail')?.textContent.includes('Mid-submit comment') || false
      }))
      if (!midState.disabled || midState.redrew) {
        throw new Error('detail redrew or re-enabled Approve button during submit: ' + JSON.stringify(midState))
      }
      await page.evaluate(() => document.querySelector('.sheet.mr-detail .mrw-approve')?.click())
      await syncBridge('Q1b duplicate click check')
      if (actCalls !== 1) throw new Error(`duplicate click sent action twice: actCalls=${actCalls}`)

      // Open Changes sub-sheet on top of the detail sheet while Approve is still submitting
      await page.evaluate(() => [...document.querySelectorAll('.sheet.mr-detail .mrd-tab')].find((b) => b.textContent.includes('Changes'))?.click())
      await until(() => page.$('.sheet .sheet-back').then(Boolean), 'Q1b Changes sub-sheet opened on top', 3000)

      // Prepare post-approve detail and release the action
      detailState = detailOf({
        url: itemUrl,
        title: 'Q1b action MR',
        canApprove: false,
        myApproved: true,
        canUnapprove: true,
        comments: [
          { author: 'alice', body: 'Before approve', at: t1 },
          { author: 'bob', body: 'After approve comment', at: t2 }
        ],
        merge: { ready: true, canAuto: false, ci: 'passed' }
      })
      const dAfter = await detailHandled()
      releaseAct()
      releaseAct = null
      await waitDetailHandled(dAfter + 1, 'Q1b post-action detail refresh settled', 4000)
      // Sub-sheet on top must STILL be open (not closed by closeSheet())
      const subStillOpen = await page.$('.sheet .sheet-back').then(Boolean)
      if (!subStillOpen) throw new Error('action completion closed the Changes sub-sheet opened on top')

      // Going Back reveals the original sheet already refreshed with Revoke and the new comment
      await page.evaluate(() => document.querySelector('.sheet .sheet-back')?.click())
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('After approve comment') && !!e.querySelector('.mrw-revoke')).catch(() => false), 'Q1b original sheet refreshed in place', 3000)
    } finally {
      releaseAct?.()
      handlers['reviews.detail'] = savedDetail
      handlers['reviews.act'] = savedAct
      handlers['reviews.diff'] = savedDiff
      reviewsOverride = null
      await closeSheets().catch(() => {})
    }
  })

  await step('Q3 hidden panel: reviews.changed does not draw view or read reviews.list while hidden, and show enters tab once', async () => {
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      const rvCalls = []
      reviewsOverride = (input) => (rvCalls.push(input), rvAnswer([rvItem(988, { title: 'Q3 initial MR' })]))
      await clickTab('MR / PR')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Q3 initial MR')).catch(() => false), 'Q3 initial MR drawn', 3000)

      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('Q3 hide sync')
      rvCalls.length = 0
      reviewsOverride = (input) => (rvCalls.push(input), rvAnswer([rvItem(989, { title: 'Q3 after show MR' })]))
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await syncBridge('Q3 hidden reviews.changed sync')
      const hiddenDom = await page.$('#main .view.reviews').then(Boolean)
      if (rvCalls.length !== 0 || hiddenDom) {
        throw new Error(`hidden reviews.changed read or drew view: rvCalls=${rvCalls.length}, dom=${hiddenDom}`)
      }

      const r0 = await reviewsHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitReviewsHandled(r0 + 1, 'Q3 show reviews.list handled', 3000)
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Q3 after show MR')).catch(() => false), 'Q3 after show MR drawn', 3000)
      if (rvCalls.length !== 1) throw new Error(`expected 1 reviews.list request on show, got ${rvCalls.length}`)
      if (rvCalls[0]?.fresh) throw new Error('show read unexpectedly set fresh: ' + JSON.stringify(rvCalls[0]))

      // Also when hidden on Changes tab: reviews.changed sends no list read; show updates badge once
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'Q3 on Changes')
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('Q3 hide on Changes sync')
      rvCalls.length = 0
      reviewsOverride = (input) => (rvCalls.push(input), rvAnswer([rvItem(990), rvItem(991)]))
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await syncBridge('Q3 hidden reviews.changed on Changes sync')
      if (rvCalls.length !== 0) throw new Error(`hidden reviews.changed on Changes sent ${rvCalls.length} list request(s)`)
      const r1 = await reviewsHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitReviewsHandled(r1 + 1, 'Q3 show on Changes badge read handled', 3000)
      await until(() => page.$eval('.badge.tb-reviews', (b) => b.textContent.trim() === '2').catch(() => false), 'Q3 badge updated to 2 on show', 2000)
      if (rvCalls.length !== 1) throw new Error(`expected 1 badge list read on show on Changes, got ${rvCalls.length}`)
    } finally {
      reviewsOverride = null
      await page.evaluate(() => {
        delete document.visibilityState
        document.dispatchEvent(new Event('visibilitychange'))
      }).catch(() => {})
    }
  })

  await step('Q8 detail: redraw restores keyboard focus to corresponding control without scrolling or stealing dialog focus', async () => {
    const savedDetail = handlers['reviews.detail']
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      const t1 = Math.floor(Date.now() / 1000) - 240
      const t2 = t1 + 60
      const t3 = t2 + 60
      const t4 = t3 + 60
      const itemUrl = 'https://gitlab.test/team/app/-/merge_requests/992'
      const tallBody = Array.from({ length: 45 }, (_, i) => `Long paragraph ${i + 1} to guarantee scrolling inside the detail sheet body.`).join('\n\n')
      let currentUpdated = t1
      let detailState = detailOf({
        url: itemUrl,
        title: 'Q8 focus MR',
        body: tallBody,
        comments: [{ author: 'alice', body: 'Q8 comment 1', at: t1 }],
        merge: { ready: true, canAuto: false, ci: 'passed', squash: false, removeSource: false }
      })
      handlers['reviews.detail'] = async () => detailState
      reviewsOverride = () => rvAnswer([rvItem(992, { url: itemUrl, title: 'Q8 focus MR', updated: currentUpdated })])

      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Q8 focus MR')).catch(() => false), 'Q8 row drawn', 3000)

      const d0 = await detailHandled()
      await page.evaluate(() => document.querySelector('.review-row')?.click())
      await waitDetailHandled(d0 + 1, 'Q8 initial detail handled')
      await until(() => page.$('.sheet.mr-detail .mrw-opts input[type="checkbox"]').then(Boolean), 'Q8 merge options drawn', 3000)

      // Focus "Squash commits" checkbox, toggle it with Space, and scroll .sheet-body to a nonzero offset
      await page.evaluate(() => {
        const lbl = [...document.querySelectorAll('.sheet.mr-detail .mrw-opts label')].find((l) => l.textContent.includes('Squash commits'))
        lbl.querySelector('input').focus()
      })
      await page.keyboard.press('Space')
      const before = await page.evaluate(() => {
        const sb = document.querySelector('.sheet.mr-detail .sheet-body')
        sb.scrollTop = 90
        const lbl = [...document.querySelectorAll('.sheet.mr-detail .mrw-opts label')].find((l) => l.textContent.includes('Squash commits'))
        const cb = lbl.querySelector('input')
        return { scrollTop: sb.scrollTop, checked: cb.checked, focused: document.activeElement === cb }
      })
      if (!(before.scrollTop > 0)) throw new Error('detail sheet body did not scroll to a nonzero position: ' + before.scrollTop)
      if (!before.checked || !before.focused) throw new Error('Squash commits not toggled and focused before redraw: ' + JSON.stringify(before))

      // Deliver a newer detail -> Squash commits keeps value and focus, scroll stays nonzero and unchanged
      currentUpdated = t2
      detailState = detailOf({
        url: itemUrl,
        title: 'Q8 focus MR',
        body: tallBody,
        comments: [
          { author: 'alice', body: 'Q8 comment 1', at: t1 },
          { author: 'bob', body: 'Q8 comment 2', at: t2 }
        ],
        merge: { ready: true, canAuto: false, ci: 'passed', squash: false, removeSource: false }
      })
      const d1 = await detailHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitDetailHandled(d1 + 1, 'Q8 redraw detail settled', 3000)
      await until(() => page.$eval('.sheet.mr-detail', (e) => e.textContent.includes('Q8 comment 2')).catch(() => false), 'Q8 comment 2 drawn', 3000)
      const after = await page.evaluate(() => {
        const sb = document.querySelector('.sheet.mr-detail .sheet-body')
        const lbl = [...document.querySelectorAll('.sheet.mr-detail .mrw-opts label')].find((l) => l.textContent.includes('Squash commits'))
        const cb = lbl?.querySelector('input')
        return { scrollTop: sb.scrollTop, checked: cb?.checked, focused: document.activeElement === cb }
      })
      if (!after.checked) throw new Error('Squash commits lost its toggled value after redraw')
      if (!after.focused) throw new Error('Squash commits lost keyboard focus after redraw')
      if (!(after.scrollTop > 0) || Math.abs(after.scrollTop - before.scrollTop) > 2) {
        throw new Error(`scroll moved across redraw: before=${before.scrollTop}, after=${after.scrollTop}`)
      }

      // Focus on a tab stays on that tab across redraw
      await page.evaluate(() => [...document.querySelectorAll('.sheet.mr-detail .mrd-tab')].find((b) => b.textContent.includes('Commits'))?.focus({ preventScroll: true }))
      currentUpdated = t3
      detailState = detailOf({
        url: itemUrl,
        title: 'Q8 focus MR',
        body: tallBody,
        comments: [{ author: 'alice', body: 'Q8 comment 3', at: t3 }],
        merge: { ready: true, canAuto: false, ci: 'passed', squash: false, removeSource: false }
      })
      const d2 = await detailHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitDetailHandled(d2 + 1, 'Q8 tab focus detail settled', 3000)
      const tabFocused = await page.evaluate(() => document.activeElement?.classList.contains('mrd-tab') && document.activeElement?.textContent.includes('Commits'))
      if (!tabFocused) throw new Error('Commits tab lost keyboard focus after redraw')

      // Dialog focus is never stolen by a detail redraw
      await page.evaluate(() => [...document.querySelectorAll('.sheet.mr-detail .mrd-bar button')].find((b) => b.textContent.trim() === 'Comment')?.click())
      await until(() => page.$('.overlay .dialog textarea').then(Boolean), 'Q8 comment dialog opened', 2000)
      await page.evaluate(() => document.querySelector('.overlay .dialog textarea').focus())
      currentUpdated = t4
      detailState = detailOf({
        url: itemUrl,
        title: 'Q8 focus MR',
        body: tallBody,
        comments: [{ author: 'alice', body: 'Q8 comment 4', at: t4 }],
        merge: { ready: true, canAuto: false, ci: 'passed', squash: false, removeSource: false }
      })
      const d3 = await detailHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitDetailHandled(d3 + 1, 'Q8 dialog focus detail settled', 3000)
      const dialogStillFocused = await page.evaluate(() => document.activeElement === document.querySelector('.overlay .dialog textarea'))
      if (!dialogStillFocused) throw new Error('detail redraw stole focus from open Comment dialog')
      await page.evaluate(() => [...document.querySelectorAll('.overlay .dialog button')].find((b) => b.textContent.trim() === 'Cancel')?.click())
      await until(() => page.$('.overlay').then((e) => !e), 'Q8 comment dialog closed', 2000)
    } finally {
      handlers['reviews.detail'] = savedDetail
      reviewsOverride = null
      await closeSheets().catch(() => {})
    }
  })

  await step('Q4 reviews: pending list request from before leaving MR / PR is not adopted on later entry', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let release1 = null
    let release2 = null
    try {
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'app loaded', 5000)
      await clickTab('MR / PR')
      // Hold request 1 (Account A) after cache.cleared leaves state.reviews null
      let req = 0
      let onReq1
      const req1Entered = new Promise((r) => (onReq1 = r))
      const gate1 = new Promise((r) => (release1 = r))
      let onReq2
      const req2Entered = new Promise((r) => (onReq2 = r))
      const gate2 = new Promise((r) => (release2 = r))
      reviewsOverride = async () => {
        const n = ++req
        if (n === 1) {
          onReq1()
          await gate1
          return rvAnswer([rvItem(995, { title: 'Q4 Account A stale MR' })])
        }
        onReq2()
        await gate2
        return rvAnswer([rvItem(996, { title: 'Q4 Account B fresh MR' })])
      }
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await withDeadline(req1Entered, 'Q4 req 1 entered', 3000)

      // Leave MR / PR while req 1 is still pending (state.reviews is still null)
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'Q4 on Changes')

      // Return to MR / PR: must start req 2 instead of adopting req 1
      await clickTab('MR / PR')
      await withDeadline(req2Entered, 'Q4 new request started instead of adopting pre-leave pending request', 3000)
      // Release req 1 first: Account A must NOT become the first paint
      const r0 = await reviewsHandled()
      release1()
      release1 = null
      await waitReviewsHandled(r0 + 1, 'Q4 stale req 1 settled')
      if (await page.$eval('#main', (e) => e.textContent.includes('Q4 Account A stale MR'))) {
        throw new Error('pre-leave request painted Account A rows after re-entering MR / PR')
      }
      release2()
      release2 = null
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Q4 Account B fresh MR')).catch(() => false), 'Q4 Account B fresh MR drawn', 3000)
    } finally {
      release1?.()
      release2?.()
      reviewsOverride = null
    }
  })

  await step('K1 reviews: automatic moreMerged drops old rows, shows held footer, retries on interval and Try again, and blocks Load more while reloading', async () => {
    const savedMore = handlers['reviews.moreMerged']
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const moreCalls = []
    let releaseReload = null
    let moreReply = ({ page: pg }) => {
      if (pg === 1) {
        return {
          items: [rvItem(9911, { provider: 'bitbucket', host: 'bitbucket.org', state: 'merged', title: 'K1 old BB merged' })],
          moreMerged: true,
          errors: [],
          holds: []
        }
      }
      return {
        items: [rvItem(9912, { provider: 'bitbucket', host: 'bitbucket.org', state: 'merged', title: 'K1 BB page 2' })],
        moreMerged: true,
        errors: [],
        holds: []
      }
    }
    try {
      let base = rvAnswer([rvItem(9910, { provider: 'bitbucket', host: 'bitbucket.org', title: 'K1 open 1' })], {
        providers: [{ provider: 'bitbucket', host: 'bitbucket.org', signedIn: true }]
      })
      reviewsOverride = () => base
      handlers['reviews.moreMerged'] = async (input = {}) => {
        moreCalls.push({ page: input.page, background: !!input.background })
        return moreReply(input)
      }
      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('K1 open 1')).catch(() => false), 'K1 open 1 drawn', 3000)
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click())
      await until(() => page.$eval('.rv-tabs button.on', (b) => b.textContent.includes('Open')).catch(() => false), 'K1 on Open tab', 2000)
      moreCalls.length = 0

      // 1. Opening All by click: no background mark
      const mm0 = await moreMergedHandled()
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('All'))?.click())
      await waitMoreMergedHandled(mm0 + 1, 'K1 All click moreMerged handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('K1 old BB merged')).catch(() => false), 'K1 merged page 1 drawn', 2000)
      if (moreCalls.length !== 1 || moreCalls[0].page !== 1 || moreCalls[0].background !== false) {
        throw new Error(`opening All must send page=1 without background mark, got ${JSON.stringify(moreCalls)}`)
      }

      // 2. Clicking Show more merged: no background mark
      const mm1 = await moreMergedHandled()
      await page.evaluate(() => document.querySelector('.rv-more-btn')?.click())
      await waitMoreMergedHandled(mm1 + 1, 'K1 Load more handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('K1 BB page 2')).catch(() => false), 'K1 merged page 2 drawn', 2000)
      if (moreCalls.length !== 2 || moreCalls[1].page !== 2 || moreCalls[1].background !== false) {
        throw new Error(`Show more merged must send page=2 without background mark, got ${JSON.stringify(moreCalls)}`)
      }

      // 3. Check (c) + (a): reviews.changed with changed inbox drops old rows, blocks Show more merged while page-1 reload is held, then shows held footer (not "No older merged")
      let onReloadEntered
      const reloadEntered = new Promise((r) => (onReloadEntered = r))
      const reloadGate = new Promise((r) => (releaseReload = r))
      moreReply = async () => {
        onReloadEntered()
        await reloadGate
        return {
          items: [rvItem(9914, { provider: 'github', host: 'github.com', state: 'merged', title: 'K1 partial GH merged' })],
          moreMerged: false,
          errors: [],
          holds: [],
          refusedHosts: ['bitbucket.org']
        }
      }
      base = rvAnswer([rvItem(9910, { provider: 'bitbucket', host: 'bitbucket.org', title: 'K1 open 2' })], {
        providers: [{ provider: 'bitbucket', host: 'bitbucket.org', signedIn: true }]
      })
      const mm2 = await moreMergedHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await withDeadline(reloadEntered, 'K1 automatic page-1 reload entered')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('K1 open 2')).catch(() => false), 'K1 open 2 drawn', 2000)

      // While page-1 reload is under way: earlier rows are dropped and Show more merged cannot send a request
      const whileReloading = await page.$eval('.reviews', (e) => {
        const moreBtn = e.querySelector('.rv-more-btn')
        if (moreBtn) moreBtn.click()
        return {
          hasOld1: e.textContent.includes('K1 old BB merged'),
          hasMoreBtn: !!moreBtn,
          footer: e.querySelector('.rv-more')?.textContent || ''
        }
      })
      await syncBridge('K1 reload in-flight Show more check')
      if (whileReloading.hasMoreBtn || moreCalls.length !== 3) {
        throw new Error(`Show more merged must not be clickable or send a request during page-1 reload: ${JSON.stringify({ whileReloading, moreCalls })}`)
      }
      if (whileReloading.hasOld1) {
        throw new Error('earlier merged rows must be dropped while page-1 reload is in flight')
      }

      releaseReload()
      releaseReload = null
      await waitMoreMergedHandled(mm2 + 1, 'K1 post-triggered moreMerged handled')
      await until(() => page.$eval('.rv-more', (e) => e.textContent.includes('Try again')).catch(() => false), 'K1 held footer drawn', 2000)
      if (moreCalls.length !== 3 || moreCalls[2].page !== 1 || moreCalls[2].background !== true) {
        throw new Error(`reviews.changed reload must carry background: true, got ${JSON.stringify(moreCalls)}`)
      }
      const afterPost = await page.$eval('.reviews', (e) => ({
        text: e.textContent,
        footer: e.querySelector('.rv-more')?.textContent || '',
        hasMoreBtn: !!e.querySelector('.rv-more-btn'),
        hasHeld: !!e.querySelector('.rv-more [data-rv-held]')
      }))
      if (afterPost.text.includes('K1 old BB merged') || afterPost.text.includes('K1 BB page 2')) {
        throw new Error(`earlier merged rows must be gone after changed inbox refusal: ${afterPost.text.slice(0, 300)}`)
      }
      if (!afterPost.text.includes('K1 partial GH merged')) {
        throw new Error(`rows that did come must be drawn: ${afterPost.text.slice(0, 300)}`)
      }
      if (!afterPost.hasHeld || !afterPost.footer.includes('Waiting') || !afterPost.footer.includes('Try again') || afterPost.footer.includes('No older merged merge requests') || afterPost.hasMoreBtn) {
        throw new Error(`expected held footer with Waiting + Try again and no "No older merged", got ${JSON.stringify(afterPost)}`)
      }

      // 4. Check (b) part 1: next interval read (even with UNCHANGED inbox) sends reviews.moreMerged again with background: true
      moreReply = () => ({ items: [], moreMerged: false, errors: [], holds: [], refusedHosts: ['bitbucket.org'] })
      const mm3 = await moreMergedHandled()
      await page.evaluate(() => {
        window.__savedDateNow = Date.now
        Date.now = () => window.__savedDateNow() + 4 * 60_000
        window.__gitxTick()
      })
      await waitMoreMergedHandled(mm3 + 1, 'K1 interval retry of held state handled')
      if (moreCalls.length !== 4 || moreCalls[3].page !== 1 || moreCalls[3].background !== true) {
        throw new Error(`interval read while held must retry with background: true, got ${JSON.stringify(moreCalls)}`)
      }
      const afterInterval = await page.$eval('.rv-more', (e) => ({ text: e.textContent || '', hasHeld: !!e.querySelector('[data-rv-held]') }))
      if (!afterInterval.hasHeld || !afterInterval.text.includes('Waiting') || !afterInterval.text.includes('Try again') || afterInterval.text.includes('No older merged merge requests')) {
        throw new Error(`expected held state kept after second refusal, got ${JSON.stringify(afterInterval)}`)
      }

      // 5. Check (b) part 2: clicking Try again sends reviews.moreMerged without background mark
      moreReply = () => ({
        items: [rvItem(9913, { provider: 'bitbucket', host: 'bitbucket.org', state: 'merged', title: 'K1 Try again BB merged' })],
        moreMerged: true,
        errors: [],
        holds: []
      })
      const mm4 = await moreMergedHandled()
      await page.evaluate(() => [...document.querySelectorAll('.rv-more button')].find((b) => b.textContent.includes('Try again'))?.click())
      await waitMoreMergedHandled(mm4 + 1, 'K1 Try again handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('K1 Try again BB merged')).catch(() => false), 'K1 Try again merged drawn', 2000)
      if (moreCalls.length !== 5 || moreCalls[4].page !== 1 || moreCalls[4].background !== false) {
        throw new Error(`Try again click must not carry background mark, got ${JSON.stringify(moreCalls)}`)
      }

      // 6. Held state also retries unmarked on Refresh, opening All, and return to MR / PR tab
      moreReply = () => ({ items: [], moreMerged: false, errors: [], holds: [], refusedHosts: ['bitbucket.org'] })
      base = rvAnswer([rvItem(9910, { provider: 'bitbucket', host: 'bitbucket.org', title: 'K1 open 3' })], {
        providers: [{ provider: 'bitbucket', host: 'bitbucket.org', signedIn: true }]
      })
      const mm5 = await moreMergedHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitMoreMergedHandled(mm5 + 1, 'K1 held before Refresh')
      moreReply = () => ({
        items: [rvItem(9915, { provider: 'bitbucket', host: 'bitbucket.org', state: 'merged', title: 'K1 refreshed BB merged' })],
        moreMerged: true,
        errors: [],
        holds: []
      })
      const mm6 = await moreMergedHandled()
      await page.evaluate(() => [...document.querySelectorAll('.reviews .history-bar button')].find((b) => b.textContent.includes('Refresh'))?.click())
      await waitMoreMergedHandled(mm6 + 1, 'K1 Refresh retry handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('K1 refreshed BB merged')).catch(() => false), 'K1 Refresh merged drawn', 2000)
      if (moreCalls.length !== 7 || moreCalls[6].page !== 1 || moreCalls[6].background !== false) {
        throw new Error(`Refresh click on held state must not carry background mark, got ${JSON.stringify(moreCalls)}`)
      }

      // Return to MR / PR tab after background post arrived while on Changes: unmarked
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'K1 on Changes', 2000)
      base = rvAnswer([rvItem(9910, { provider: 'bitbucket', host: 'bitbucket.org', title: 'K1 open 4' })], {
        providers: [{ provider: 'bitbucket', host: 'bitbucket.org', signedIn: true }]
      })
      const rvBefore = await reviewsHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitReviewsHandled(rvBefore + 1, 'K1 background post handled on Changes')
      if (moreCalls.length !== 7) {
        throw new Error(`moreMerged must not fire while on Changes tab, got ${JSON.stringify(moreCalls)}`)
      }
      const mm7 = await moreMergedHandled()
      await clickTab('MR / PR')
      await waitMoreMergedHandled(mm7 + 1, 'K1 return-to-tab moreMerged handled')
      if (moreCalls.length !== 8 || moreCalls[7].page !== 1 || moreCalls[7].background !== false) {
        throw new Error(`return to MR / PR tab must not carry background mark, got ${JSON.stringify(moreCalls)}`)
      }
    } finally {
      releaseReload?.()
      await page.evaluate(() => {
        if (window.__savedDateNow) {
          Date.now = window.__savedDateNow
          delete window.__savedDateNow
        }
      }).catch(() => {})
      handlers['reviews.moreMerged'] = savedMore
      reviewsOverride = null
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click()).catch(() => {})
    }
  })

  await step('K2 reviews: dropped person moreMerged from All click re-sends without background mark after reviews.changed', async () => {
    const savedMore = handlers['reviews.moreMerged']
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let releaseFirst = null
    const moreCalls = []
    try {
      let base = rvAnswer([rvItem(9920, { provider: 'bitbucket', host: 'bitbucket.org', title: 'K2 open 1' })], {
        providers: [{ provider: 'bitbucket', host: 'bitbucket.org', signedIn: true }]
      })
      reviewsOverride = () => base
      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('K2 open 1')).catch(() => false), 'K2 open 1 drawn', 3000)
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click())
      await until(() => page.$eval('.rv-tabs button.on', (b) => b.textContent.includes('Open')).catch(() => false), 'K2 on Open tab', 2000)

      let onFirstEntered
      const firstEntered = new Promise((r) => (onFirstEntered = r))
      const firstGate = new Promise((r) => (releaseFirst = r))
      let onSecondEntered
      const secondEntered = new Promise((r) => (onSecondEntered = r))
      handlers['reviews.moreMerged'] = async (input = {}) => {
        moreCalls.push({ page: input.page, background: !!input.background })
        if (moreCalls.length === 1) {
          onFirstEntered()
          await firstGate
          return { items: [rvItem(9921, { state: 'merged', title: 'K2 stale merged 1' })], moreMerged: true, errors: [], holds: [] }
        }
        onSecondEntered()
        return { items: [rvItem(9922, { state: 'merged', title: 'K2 fresh merged 1' })], moreMerged: true, errors: [], holds: [] }
      }

      // Click All (person's own action) and hold the first merged answer
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('All'))?.click())
      await withDeadline(firstEntered, 'K2 first moreMerged entered')
      if (moreCalls[0].background !== false) {
        throw new Error(`first All click must not carry background mark, got ${JSON.stringify(moreCalls)}`)
      }

      // Deliver a reviews.changed post with a changed inbox while the person's All request is in flight
      base = rvAnswer([rvItem(9920, { provider: 'bitbucket', host: 'bitbucket.org', title: 'K2 open 2' })], {
        providers: [{ provider: 'bitbucket', host: 'bitbucket.org', signedIn: true }]
      })
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('K2 open 2')).catch(() => false), 'K2 open 2 drawn', 2000)

      // Release the dropped first request: the re-sent second request must carry no background mark
      releaseFirst()
      releaseFirst = null
      await withDeadline(secondEntered, 'K2 re-sent moreMerged entered')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('K2 fresh merged 1')).catch(() => false), 'K2 fresh merged 1 drawn', 2000)
      if (moreCalls.length !== 2 || moreCalls[1].page !== 1 || moreCalls[1].background !== false) {
        throw new Error(`re-send of person's All click must carry no background mark, got ${JSON.stringify(moreCalls)}`)
      }
    } finally {
      releaseFirst?.()
      handlers['reviews.moreMerged'] = savedMore
      reviewsOverride = null
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click()).catch(() => {})
    }
  })

  await step('U2 pipelines: failed recovery read retries on later watch ping at watch interval, not on 401 or 403', async () => {
    const t1 = 1_700_000_250_000
    const calls = []
    await captureWatchIntervals()
    await page.evaluate(() => {
      window.__savedDateNow = Date.now
      window.__u2Offset = 0
      Date.now = () => window.__savedDateNow() + window.__u2Offset
    })
    const advanceNow = (ms) => page.evaluate((d) => (window.__u2Offset += d), ms)
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'U2 on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(996, { state: 'running', title: 'U2 running initial' })], {
          cache: { at: t1, interval: 15000, failed: false, fromCache: false, stored: false }
        })
      )
      pipeWatchOverride = () => ({ ok: true, at: null, known: true })
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('U2 running initial')).catch(() => false), 'U2 initial running row drawn', 3000)
      await waitPipesHandled(p0 + 1, 'U2 initial list handled')
      await waitWatchHandled(w0 + 1, 'U2 initial watch handled')
      if (calls.length !== 1) throw new Error(`expected 1 initial read, got ${calls.length}`)

      // Restart: first recovery read fails with HTTP 500
      pipelinesOverride = (input) => {
        calls.push(input?.args)
        throw new Error('gitlab.test: HTTP 500')
      }
      pipeWatchOverride = () => ({ ok: true, at: null, known: false })
      if (!(await fireWatchHeartbeat())) throw new Error('U2 no watch interval registered')
      await waitWatchHandled(w0 + 2, 'U2 500 watch ping handled')
      await waitPipesHandled(p0 + 2, 'U2 500 recovery read handled')
      await until(() => page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('HTTP 500')).catch(() => false), 'U2 500 error drawn', 3000)
      if (calls.length !== 2) throw new Error(`expected 1 failed recovery read, got ${calls.length - 1}`)

      // Service recovers; ping before the 15s watch interval must not retry yet
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(996, { state: 'running', title: 'U2 recovered row' })], {
          cache: { at: t1 + 20_000, interval: 15000, failed: false, fromCache: false, stored: false }
        })
      )
      await advanceNow(5_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 3, 'U2 early ping handled')
      await syncBridge('U2 early ping bridge')
      if (calls.length !== 2) throw new Error(`recovery read retried before watch interval: calls=${calls.length}`)

      // Later ping after the 15s watch interval retries once and restores the rows
      await advanceNow(15_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 4, 'U2 due retry ping handled')
      await waitPipesHandled(p0 + 3, 'U2 retry read handled')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('U2 recovered row')).catch(() => false), 'U2 recovered row drawn', 3000)
      if (calls.length !== 3) throw new Error(`expected 1 retry read after interval, got calls=${calls.length}`)

      // Reset unknown state via known: true, then restart with 401 -> no retry on later pings
      pipeWatchOverride = () => ({ ok: true, at: null, known: true })
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 5, 'U2 known true before 401 handled')

      pipelinesOverride = (input) => {
        calls.push(input?.args)
        throw new Error('Sign-in error for gitlab.test (HTTP 401)')
      }
      pipeWatchOverride = () => ({ ok: true, at: null, known: false })
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 6, 'U2 401 watch ping handled')
      await waitPipesHandled(p0 + 4, 'U2 401 recovery read handled')
      await until(() => page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('HTTP 401')).catch(() => false), 'U2 401 error drawn', 3000)
      if (calls.length !== 4) throw new Error(`expected 4 calls after 401, got ${calls.length}`)

      await advanceNow(30_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 7, 'U2 post-401 ping handled')
      await syncBridge('U2 post-401 ping bridge')
      if (calls.length !== 4) throw new Error(`401 recovery read must not retry on later ping: calls=${calls.length}`)

      // Refused 403 is also not retried on later pings
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'U2 on Changes before 403')
      const w403 = await watchHandled()
      const p403 = await pipesHandled()
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(997, { state: 'running', title: 'U2 running before 403' })], {
          cache: { at: t1 + 60_000, interval: 15000, failed: false, fromCache: false, stored: false }
        })
      )
      pipeWatchOverride = () => ({ ok: true, at: null, known: true })
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('U2 running before 403')).catch(() => false), 'U2 before 403 drawn', 3000)
      await waitPipesHandled(p403 + 1, 'U2 before 403 list handled')
      await waitWatchHandled(w403 + 1, 'U2 before 403 watch handled')

      pipelinesOverride = (input) => {
        calls.push(input?.args)
        throw new Error('The saved Git login for gitlab.test is not allowed to do this (HTTP 403: Forbidden)')
      }
      pipeWatchOverride = () => ({ ok: true, at: null, known: false })
      await fireWatchHeartbeat()
      await waitWatchHandled(w403 + 2, 'U2 403 watch ping handled')
      await waitPipesHandled(p403 + 2, 'U2 403 recovery read handled')
      await until(() => page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('HTTP 403')).catch(() => false), 'U2 403 error drawn', 3000)
      const countAt403 = calls.length
      await advanceNow(30_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w403 + 3, 'U2 post-403 ping handled')
      await syncBridge('U2 post-403 ping bridge')
      if (calls.length !== countAt403) throw new Error(`403 recovery read must not retry on later ping: calls=${calls.length} vs ${countAt403}`)
    } finally {
      await page.evaluate(() => {
        if (window.__savedDateNow) {
          Date.now = window.__savedDateNow
          delete window.__savedDateNow
          delete window.__u2Offset
        }
      }).catch(() => {})
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  await step('U3 reviews: account switch with identical empty open inboxes drops earlier merged rows and asks for second', async () => {
    const savedMore = handlers['reviews.moreMerged']
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const moreCalls = []
    let releaseHeld = null
    try {
      let currentAccount = 1
      let moreReply = () => ({
        items: [rvItem(9931, { provider: 'gitlab', host: 'gitlab.test', state: 'merged', title: 'U3 account A merged' })],
        moreMerged: true,
        errors: [],
        holds: []
      })
      reviewsOverride = () =>
        rvAnswer([], {
          providers: [{ provider: 'gitlab', host: 'gitlab.test', signedIn: true, via: 'git', account: currentAccount }]
        })
      handlers['reviews.moreMerged'] = async (input = {}) => {
        moreCalls.push({ page: input.page, account: currentAccount })
        return moreReply(input)
      }

      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('All')).catch(() => false), 'U3 MR/PR tab drawn', 3000)
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click())
      await until(() => page.$eval('.rv-tabs button.on', (b) => b.textContent.includes('Open')).catch(() => false), 'U3 on Open tab', 2000)
      moreCalls.length = 0

      // Account A opens All with an empty open inbox and gets Account A's merged row
      const mm0 = await moreMergedHandled()
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('All'))?.click())
      await waitMoreMergedHandled(mm0 + 1, 'U3 account A moreMerged handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('U3 account A merged')).catch(() => false), 'U3 account A merged drawn', 3000)
      if (moreCalls.length !== 1) throw new Error(`expected 1 moreMerged call for account A, got ${moreCalls.length}`)

      // Switch to Account B with identical empty open inbox and a different merged row
      currentAccount = 2
      moreReply = () => ({
        items: [rvItem(9932, { provider: 'gitlab', host: 'gitlab.test', state: 'merged', title: 'U3 account B merged' })],
        moreMerged: true,
        errors: [],
        holds: []
      })
      const mm1 = await moreMergedHandled()
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await waitMoreMergedHandled(mm1 + 1, 'U3 account B moreMerged handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('U3 account B merged') && !e.textContent.includes('U3 account A merged')).catch(() => false), 'U3 account B merged replaces account A', 3000)
      if (moreCalls.length !== 2 || moreCalls[1].account !== 2) {
        throw new Error(`expected second moreMerged for account B, got ${JSON.stringify(moreCalls)}`)
      }

      // Pending merged page-1 request started under account B while account C's list is in flight must be dropped when account C lands
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click())
      await until(() => page.$eval('.rv-tabs button.on', (b) => b.textContent.includes('Open')).catch(() => false), 'U3 back on Open tab', 2000)

      let onListCEntered
      const listCEntered = new Promise((r) => (onListCEntered = r))
      let releaseListC = null
      const listCGate = new Promise((r) => (releaseListC = r))
      let onHeldEntered
      const heldEntered = new Promise((r) => (onHeldEntered = r))
      const heldGate = new Promise((r) => (releaseHeld = r))
      let onCEntered
      const cEntered = new Promise((r) => (onCEntered = r))
      let holdListC = true
      let pendingCalls = 0
      reviewsOverride = async () => {
        if (holdListC && currentAccount === 3) {
          holdListC = false
          onListCEntered()
          await listCGate
        }
        return rvAnswer([], {
          providers: [{ provider: 'gitlab', host: 'gitlab.test', signedIn: true, via: 'git', account: currentAccount }]
        })
      }
      moreReply = async () => {
        const n = ++pendingCalls
        if (n === 1) {
          onHeldEntered()
          await heldGate
          return { items: [rvItem(9933, { provider: 'gitlab', host: 'gitlab.test', state: 'merged', title: 'U3 stale B pending' })], moreMerged: false, errors: [], holds: [] }
        }
        onCEntered()
        return { items: [rvItem(9934, { provider: 'gitlab', host: 'gitlab.test', state: 'merged', title: 'U3 account C merged' })], moreMerged: false, errors: [], holds: [] }
      }
      try {
        // Account B's rvMore is still cached from earlier; invalidate via Switch to C whose list is held,
        // while still showing account B open inbox and clicking All (with rvMore cleared via Retry or switch):
        // Better: start C's list (held), click All under B -> starts loadMerged(1) with seq > C's list seq!
        // First clear rvMore by switching to Changes and back, or clicking All after a fresh B list:
        currentAccount = 2
        reviewsOverride = async () => {
          if (holdListC && currentAccount === 3) {
            holdListC = false
            onListCEntered()
            await listCGate
          }
          return rvAnswer([], {
            providers: [{ provider: 'gitlab', host: 'gitlab.test', signedIn: true, via: 'git', account: currentAccount }]
          })
        }
        // Account B has no merged rows loaded yet after switching to a fresh account 20 -> Open tab
        currentAccount = 20
        const rvBefore20 = await reviewsHandled()
        await page.evaluate(() => window.__post('reviews.changed', {}))
        await waitReviewsHandled(rvBefore20 + 1, 'U3 account 20 inbox handled')

        // Now start Account C (account 3) list and hold it; while held, click All under account 20
        currentAccount = 3
        await page.evaluate(() => window.__post('reviews.changed', {}))
        await withDeadline(listCEntered, 'U3 account C list entered')
        await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('All'))?.click())
        await withDeadline(heldEntered, 'U3 held account 20 moreMerged entered')

        // Account C list resolves BEFORE account 20's moreMerged settles
        const rvBeforeC = await reviewsHandled()
        releaseListC()
        releaseListC = null
        await waitReviewsHandled(rvBeforeC + 1, 'U3 account C list handled')

        // Release account 20's pending moreMerged: it must be dropped and replaced by account C's merged rows
        releaseHeld()
        releaseHeld = null
        await withDeadline(cEntered, 'U3 account C replacement moreMerged entered')
        await until(() => page.$eval('.reviews', (e) => e.textContent.includes('U3 account C merged') && !e.textContent.includes('U3 stale B pending')).catch(() => false), 'U3 account C merged drawn without stale pending row', 3000)
      } finally {
        releaseListC?.()
      }
    } finally {
      releaseHeld?.()
      handlers['reviews.moreMerged'] = savedMore
      reviewsOverride = null
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click()).catch(() => {})
    }
  })

  await step('U4 reviews: held moreMerged settling after clear cache while hidden sends no request until shown', async () => {
    const savedMore = handlers['reviews.moreMerged']
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let releaseFirst = null
    let listCalls = 0
    let moreCalls = 0
    try {
      let base = rvAnswer([rvItem(9940, { title: 'U4 open initial' })])
      reviewsOverride = () => {
        listCalls++
        return base
      }
      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('U4 open initial')).catch(() => false), 'U4 open initial drawn', 3000)
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click())
      await until(() => page.$eval('.rv-tabs button.on', (b) => b.textContent.includes('Open')).catch(() => false), 'U4 on Open tab', 2000)

      let onFirstEntered
      const firstEntered = new Promise((r) => (onFirstEntered = r))
      const firstGate = new Promise((r) => (releaseFirst = r))
      handlers['reviews.moreMerged'] = async () => {
        const n = ++moreCalls
        if (n === 1) {
          onFirstEntered()
          await firstGate
          return { items: [rvItem(9941, { state: 'merged', title: 'U4 stale merged 1' })], moreMerged: false, errors: [], holds: [] }
        }
        return { items: [rvItem(9942, { state: 'merged', title: 'U4 fresh merged after show' })], moreMerged: false, errors: [], holds: [] }
      }

      // Open All and hold the first reviews.moreMerged answer
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('All'))?.click())
      await withDeadline(firstEntered, 'U4 first moreMerged entered')

      // Hide the panel, then post cache.cleared
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await syncBridge('U4 hide bridge sync')
      listCalls = 0
      await page.evaluate(() => window.__post('cache.cleared', {}))
      await syncBridge('U4 clear cache while hidden bridge sync')
      if (listCalls !== 0) throw new Error(`cache.cleared while hidden triggered ${listCalls} list call(s)`)

      // Release the held moreMerged answer while still hidden: must not trigger reviews.list or retry moreMerged
      const mmBeforeRelease = await moreMergedHandled()
      releaseFirst()
      releaseFirst = null
      await waitMoreMergedHandled(mmBeforeRelease + 1, 'U4 held moreMerged settled while hidden')
      await syncBridge('U4 post-release hidden bridge sync')
      if (listCalls !== 0) throw new Error(`held moreMerged settling while hidden triggered ${listCalls} reviews.list call(s)`)
      if (moreCalls !== 1) throw new Error(`held moreMerged settling while hidden triggered extra moreMerged: total=${moreCalls}`)

      // Show the panel: exactly one reviews.list request, then fresh merged row drawn
      base = rvAnswer([rvItem(9943, { title: 'U4 open after show' })])
      const rvBeforeShow = await reviewsHandled()
      const mmBeforeShow = await moreMergedHandled()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitReviewsHandled(rvBeforeShow + 1, 'U4 show reviews.list handled')
      await waitMoreMergedHandled(mmBeforeShow + 1, 'U4 show moreMerged handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('U4 open after show') && e.textContent.includes('U4 fresh merged after show')).catch(() => false), 'U4 fresh rows drawn after show', 3000)
      await syncBridge('U4 post-show bridge sync')
      if (listCalls !== 1) throw new Error(`expected exactly 1 reviews.list call on show, got ${listCalls}`)
    } finally {
      releaseFirst?.()
      await page.evaluate(() => {
        delete document.visibilityState
        document.dispatchEvent(new Event('visibilitychange'))
      }).catch(() => {})
      handlers['reviews.moreMerged'] = savedMore
      reviewsOverride = null
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click()).catch(() => {})
    }
  })

  await step('M1 reviews: unresolved account drops merged pages on tab entry rather than keeping earlier ones', async () => {
    const savedMore = handlers['reviews.moreMerged']
    const moreCalls = []
    try {
      let mergedTitle = 'M1 unresolved account A merged'
      reviewsOverride = () =>
        rvAnswer([], {
          providers: [{ provider: 'gitlab', host: 'gitlab.test', signedIn: true, via: 'cli', account: null }]
        })
      handlers['reviews.moreMerged'] = async (input = {}) => {
        moreCalls.push(input.page)
        return {
          items: [rvItem(9951, { provider: 'gitlab', host: 'gitlab.test', state: 'merged', title: mergedTitle })],
          moreMerged: false,
          errors: [],
          holds: []
        }
      }

      await clickTab('MR / PR')
      await page.evaluate(() => window.__post('reviews.changed', {}))
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('All')).catch(() => false), 'M1 MR/PR tab drawn', 3000)
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click())
      await until(() => page.$eval('.rv-tabs button.on', (b) => b.textContent.includes('Open')).catch(() => false), 'M1 on Open tab', 2000)
      moreCalls.length = 0

      const mm0 = await moreMergedHandled()
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('All'))?.click())
      await waitMoreMergedHandled(mm0 + 1, 'M1 first moreMerged handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('M1 unresolved account A merged')).catch(() => false), 'M1 account A merged drawn', 3000)

      // Leave MR / PR and re-enter while account is unresolved (account: null): old merged page must be dropped and reloaded
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'M1 on Changes', 2000)
      mergedTitle = 'M1 unresolved account B merged'
      const mm1 = await moreMergedHandled()
      await clickTab('MR / PR')
      await waitMoreMergedHandled(mm1 + 1, 'M1 re-entry moreMerged handled')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('M1 unresolved account B merged') && !e.textContent.includes('M1 unresolved account A merged')).catch(() => false), 'M1 account B merged replaces A on re-entry', 3000)
      if (moreCalls.length !== 2) throw new Error(`expected 2 moreMerged calls across unresolved re-entry, got ${moreCalls.length}`)
    } finally {
      handlers['reviews.moreMerged'] = savedMore
      reviewsOverride = null
      await page.evaluate(() => [...document.querySelectorAll('.rv-tabs button')].find((b) => b.textContent.includes('Open'))?.click()).catch(() => {})
    }
  })

  await step('M2 pipelines: failed reload from null watch on finished list, Try again, and tab re-entry all retry at watch interval', async () => {
    const t1 = 1_700_000_300_000
    const calls = []
    await captureWatchIntervals()
    await page.evaluate(() => {
      window.__savedDateNow = Date.now
      window.__m2Offset = 0
      Date.now = () => window.__savedDateNow() + window.__m2Offset
    })
    const advanceNow = (ms) => page.evaluate((d) => (window.__m2Offset += d), ms)
    try {
      // Path (a): finished list (no running row) gets watch time t1 -> null, reload fails with 500, later ping retries
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'M2a on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(9961, { state: 'passed', title: 'M2a finished initial' })], {
          cache: { at: t1, interval: null, failed: false, fromCache: true, stored: true }
        })
      )
      pipeWatchOverride = () => ({ ok: true, at: t1, known: true })
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('M2a finished initial')).catch(() => false), 'M2a finished initial drawn', 3000)
      await waitPipesHandled(p0 + 1, 'M2a initial list handled')
      await waitWatchHandled(w0 + 1, 'M2a initial watch handled')

      pipelinesOverride = (input) => {
        calls.push(input?.args)
        throw new Error('gitlab.test: HTTP 500')
      }
      pipeWatchOverride = () => ({ ok: true, at: null, known: false })
      if (!(await fireWatchHeartbeat())) throw new Error('M2a no watch interval registered')
      await waitWatchHandled(w0 + 2, 'M2a null watch ping handled')
      await waitPipesHandled(p0 + 2, 'M2a failed reload handled')
      await until(() => page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('HTTP 500')).catch(() => false), 'M2a 500 error drawn', 3000)

      // Service recovers; ping before 10s interval does not retry; ping after 10s interval retries and restores rows
      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(9961, { state: 'passed', title: 'M2a recovered row' })], {
          cache: { at: t1 + 20_000, interval: null, failed: false, fromCache: false, stored: false }
        })
      )
      const beforeEarlyA = calls.length
      await advanceNow(3_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 3, 'M2a early ping handled')
      await syncBridge('M2a early ping bridge')
      if (calls.length !== beforeEarlyA) throw new Error(`M2a retried before watch interval: ${calls.length} vs ${beforeEarlyA}`)

      await advanceNow(10_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w0 + 4, 'M2a due retry ping handled')
      await waitPipesHandled(p0 + 3, 'M2a retry read handled')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('M2a recovered row')).catch(() => false), 'M2a recovered row drawn', 3000)

      // Path (b1): Try again fails with 500 -> later ping still retries and restores rows
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'M2b1 on Changes')
      const w1 = await watchHandled()
      const p1 = await pipesHandled()
      pipelinesOverride = (input) => {
        calls.push(input?.args)
        throw new Error('gitlab.test: HTTP 500 initial')
      }
      pipeWatchOverride = () => ({ ok: true, at: null, known: false })
      await clickTab('Pipelines')
      await waitPipesHandled(p1 + 1, 'M2b1 initial 500 handled')
      await waitWatchHandled(w1 + 1, 'M2b1 initial watch handled')
      await until(() => page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('HTTP 500 initial')).catch(() => false), 'M2b1 initial 500 drawn', 3000)

      pipelinesOverride = (input) => {
        calls.push(input?.args)
        throw new Error('gitlab.test: HTTP 500 try-again')
      }
      await page.evaluate(() => [...document.querySelectorAll('.pipes-tab .empty button')].find((b) => b.textContent.includes('Try again'))?.click())
      await waitPipesHandled(p1 + 2, 'M2b1 Try again 500 handled')
      await until(() => page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('HTTP 500 try-again')).catch(() => false), 'M2b1 Try again 500 drawn', 3000)

      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(9962, { state: 'passed', title: 'M2b1 recovered after Try again' })], {
          cache: { at: t1 + 40_000, interval: null, failed: false, fromCache: false, stored: false }
        })
      )
      const beforeEarlyB1 = calls.length
      await advanceNow(3_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w1 + 2, 'M2b1 early ping handled')
      await syncBridge('M2b1 early ping bridge')
      if (calls.length !== beforeEarlyB1) throw new Error(`M2b1 retried before watch interval: ${calls.length} vs ${beforeEarlyB1}`)

      await advanceNow(10_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w1 + 3, 'M2b1 due retry ping handled')
      await waitPipesHandled(p1 + 3, 'M2b1 retry read handled')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('M2b1 recovered after Try again')).catch(() => false), 'M2b1 recovered row drawn', 3000)

      // Path (b2): re-entering the tab while service fails with 500 arms retry on later ping; 401 does not
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'M2b2 on Changes')
      const w2 = await watchHandled()
      const p2 = await pipesHandled()
      pipelinesOverride = (input) => {
        calls.push(input?.args)
        throw new Error('gitlab.test: HTTP 500 reentry')
      }
      pipeWatchOverride = () => ({ ok: true, at: null, known: false })
      await clickTab('Pipelines')
      await waitPipesHandled(p2 + 1, 'M2b2 reentry 500 handled')
      await waitWatchHandled(w2 + 1, 'M2b2 reentry watch handled')
      await until(() => page.$eval('.pipes-tab .empty', (e) => e.textContent.includes('HTTP 500 reentry')).catch(() => false), 'M2b2 reentry 500 drawn', 3000)

      pipelinesOverride = (input) => (
        calls.push(input?.args),
        pipeAnswer([pipeItem(9963, { state: 'passed', title: 'M2b2 recovered after reentry' })], {
          cache: { at: t1 + 60_000, interval: null, failed: false, fromCache: false, stored: false }
        })
      )
      await advanceNow(10_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w2 + 2, 'M2b2 due retry ping handled')
      await waitPipesHandled(p2 + 2, 'M2b2 retry read handled')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('M2b2 recovered after reentry')).catch(() => false), 'M2b2 recovered row drawn', 3000)

      // Re-entering tab with 401 must not retry on later ping
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'M2b2 on Changes before 401')
      const w3 = await watchHandled()
      const p3 = await pipesHandled()
      pipelinesOverride = (input) => {
        calls.push(input?.args)
        throw new Error('Sign-in error for gitlab.test (HTTP 401)')
      }
      await clickTab('Pipelines')
      await waitPipesHandled(p3 + 1, 'M2b2 reentry 401 handled')
      await waitWatchHandled(w3 + 1, 'M2b2 reentry 401 watch handled')
      const countAt401 = calls.length
      await advanceNow(30_000)
      await fireWatchHeartbeat()
      await waitWatchHandled(w3 + 2, 'M2b2 post-401 ping handled')
      await syncBridge('M2b2 post-401 bridge')
      if (calls.length !== countAt401) throw new Error(`M2b2 401 retried on later ping: ${calls.length} vs ${countAt401}`)
    } finally {
      await page.evaluate(() => {
        if (window.__savedDateNow) {
          Date.now = window.__savedDateNow
          delete window.__savedDateNow
          delete window.__m2Offset
        }
      }).catch(() => {})
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  await step('M4a pipelines: every panel pipelines read sends the same surfaceId as pipelines.watch id', async () => {
    const t1 = 1_700_000_360_000
    const watchIds = []
    const pipeCalls = []
    await captureWatchIntervals()
    try {
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'M4a on Changes')
      const w0 = await watchHandled()
      const p0 = await pipesHandled()
      pipelinesOverride = (input) => (
        pipeCalls.push(input?.args),
        pipeAnswer([pipeItem(9970, { state: 'running', title: 'M4a running row' })], {
          cache: { at: t1, interval: 15000, failed: false, fromCache: false, stored: false }
        })
      )
      pipeWatchOverride = (input) => {
        if (input?.visible) watchIds.push(input.id)
        return { ok: true, at: null, known: true }
      }
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('M4a running row')).catch(() => false), 'M4a initial row drawn', 3000)
      await waitPipesHandled(p0 + 1, 'M4a initial read handled')
      await waitWatchHandled(w0 + 1, 'M4a initial watch handled')

      // Trigger a pipelines.changed reload
      await page.evaluate((r) => window.__post('pipelines.changed', { repo: r }), repo)
      await waitPipesHandled(p0 + 2, 'M4a changed read handled')

      // Trigger a known: false recovery read
      pipeWatchOverride = (input) => {
        if (input?.visible) watchIds.push(input.id)
        return { ok: true, at: null, known: false }
      }
      if (!(await fireWatchHeartbeat())) throw new Error('M4a no watch interval registered')
      await waitWatchHandled(w0 + 2, 'M4a recovery watch handled')
      await waitPipesHandled(p0 + 3, 'M4a recovery read handled')

      // Trigger a manual Refresh
      await page.evaluate(() => [...document.querySelectorAll('.pipes-tab .history-bar button')].find((b) => b.textContent.includes('Refresh'))?.click())
      await waitPipesHandled(p0 + 4, 'M4a manual Refresh handled')

      if (!watchIds.length || typeof watchIds[0] !== 'string' || !watchIds[0]) {
        throw new Error(`expected non-empty watch id, got ${JSON.stringify(watchIds)}`)
      }
      const sid = watchIds[0]
      if (!watchIds.every((id) => id === sid)) {
        throw new Error(`watch pings used differing ids: ${JSON.stringify(watchIds)}`)
      }
      if (pipeCalls.length < 4) {
        throw new Error(`expected at least 4 pipelines calls, got ${pipeCalls.length}`)
      }
      const bad = pipeCalls.filter((a) => a?.surfaceId !== sid)
      if (bad.length) {
        throw new Error(`pipelines read(s) did not carry watch id ${sid} as surfaceId: ${JSON.stringify(bad)}`)
      }
    } finally {
      pipelinesOverride = null
      pipeWatchOverride = null
      await restoreWatchIntervals()
    }
  })

  await step('Y1 repo switch: shows loading skeleton until worker answers, isolates A from B, restores tab/scroll/open commit after answer, and refreshes worker-cached tabs', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const repoA = path.join(root, 'y1-repo-a')
    const repoB = path.join(root, 'y1-repo-b')
    const repoC = path.join(root, 'y1-repo-c')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })
    mkdirSync(repoC, { recursive: true })
    gIn(repoA, 'init', '-q', '-b', 'branch-a-y1')
    for (let i = 1; i <= 5; i++) {
      writeFileSync(path.join(repoA, `a${i}.txt`), `A ${i}\n`)
      gIn(repoA, 'add', '.')
      gIn(repoA, 'commit', '-qm', `Y1-A commit ${i}`)
    }
    writeFileSync(path.join(repoA, 'a1.txt'), 'stashed-a\n')
    gIn(repoA, 'stash', 'push', '-qm', 'A stash')
    writeFileSync(path.join(repoA, 'a1.txt'), 'dirty-a1\n')
    writeFileSync(path.join(repoA, 'a2.txt'), 'dirty-a2\n')

    gIn(repoB, 'init', '-q', '-b', 'branch-b-y1')
    for (let i = 1; i <= 25; i++) {
      writeFileSync(path.join(repoB, `b${i}.txt`), `B ${i}\n`)
      gIn(repoB, 'add', '.')
      gIn(repoB, 'commit', '-qm', `Y1-B commit ${i}`)
    }
    writeFileSync(path.join(repoB, 'b1.txt'), 'dirty-b1\n')

    gIn(repoC, 'init', '-q', '-b', 'branch-c-y1')
    writeFileSync(path.join(repoC, 'c1.txt'), 'C 1\n')
    gIn(repoC, 'add', '.')
    gIn(repoC, 'commit', '-qm', 'Y1-C commit 1')

    let activeY1 = repoB
    let releaseB = null
    let releaseB2 = null
    let releaseC = null
    let releaseB3 = null
    let releaseB4 = null
    let bDelayTimer = null
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    await page.evaluate(() => {
      window.__y1Paused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__y1Paused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeY1,
        workspaces: [
          { name: 'y1-repo-a', branch: 'branch-a-y1', path: repoA },
          { name: 'y1-repo-b', branch: 'branch-b-y1', path: repoB },
          { name: 'y1-repo-c', branch: 'branch-c-y1', path: repoC }
        ]
      })

      await clickTab('History')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('History')), 'Y1 start on History')

      // Load repo B once so it has a full snapshot, remembered History tab, scroll offset and open commit
      activeY1 = repoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'y1-repo-b').catch(() => false), 'Y1 initial B loaded')
      await until(() => page.$eval('#main', (e) => e.textContent.includes('Y1-B commit 25')).catch(() => false), 'Y1 initial B history loaded')
      await until(() => page.evaluate((k) => { const s = JSON.parse(localStorage.getItem(k) || 'null'); return Boolean(s?.status && s?.refs && s?.commits?.length) }, snapKey(repoB)), 'Y1 B snapshot stored')

      await page.evaluate(() => {
        const m = document.querySelector('#main')
        m.scrollTop = 220
        m.dispatchEvent(new Event('scroll'))
      })
      await until(() => page.evaluate((k) => (JSON.parse(localStorage.getItem(k) || '{}').scroll || 0) > 100, viewKey(repoB)), 'Y1 B scroll remembered')
      await page.evaluate(() => {
        const row = [...document.querySelectorAll('#main .commit-row')].find((r) => r.textContent.includes('Y1-B commit 18'))
        row?.click()
      })
      await until(() => page.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || '{}').open), viewKey(repoB)), 'Y1 B open commit remembered')
      await until(() => page.$('#main .commit-inline').then(Boolean), 'Y1 B inline detail open')
      await page.evaluate(() => {
        const m = document.querySelector('#main')
        m.scrollTop = 220
        m.dispatchEvent(new Event('scroll'))
      })
      await until(() => page.evaluate((k) => (JSON.parse(localStorage.getItem(k) || '{}').scroll || 0) >= 200, viewKey(repoB)), 'Y1 B scroll >= 200 remembered')

      // Load repo A once so it also has a snapshot, remembered History tab, and distinct branch/commits/counts
      activeY1 = repoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'y1-repo-a').catch(() => false), 'Y1 A loaded')
      await clickTab('History')
      await until(() => page.$eval('#branchLine .branch-chip .ellipsis', (e) => e.textContent === 'branch-a-y1').catch(() => false), 'Y1 A branch shown')
      await until(() => page.$eval('#main', (e) => e.textContent.includes('Y1-A commit 5')).catch(() => false), 'Y1 A history loaded')
      await until(() => page.$eval('.badge.tb-changes', (e) => e.textContent.trim() === '2').catch(() => false), 'Y1 A changes badge 2')
      await until(() => page.$eval('.badge.tb-stash', (e) => e.textContent.trim() === '1').catch(() => false), 'Y1 A stash badge 1')
      await until(() => page.evaluate((k) => { const s = JSON.parse(localStorage.getItem(k) || 'null'); return Boolean(s?.status && s?.refs && s?.commits?.length) }, snapKey(repoA)), 'Y1 A snapshot stored')

      // Create a fresh commit and branch on repo B on disk after B's snapshot was saved
      gIn(repoB, 'branch', 'fresh-branch-b')
      writeFileSync(path.join(repoB, 'b26.txt'), 'B 26\n')
      gIn(repoB, 'add', 'b26.txt')
      gIn(repoB, 'commit', '-qm', 'Y1-B fresh after snap')

      // Hold B's status and refs behind a controlled gate
      let gateReleased = false
      const entered = { status: false, refs: false }
      let onBothEntered
      const bothEntered = new Promise((r) => (onBothEntered = r))
      const bGate = new Promise((r) => (releaseB = () => ((gateReleased = true), r())))
      gitGate = async (input) => {
        if (input?.repo === repoB && (input.op === 'status' || input.op === 'refs')) {
          entered[input.op] = true
          if (entered.status && entered.refs) onBothEntered()
          await bGate
        }
      }

      // Switch to B via workspace.changed and measure time to skeleton while reads are held
      activeY1 = repoB
      const skelMeasured = await page.evaluate(() => new Promise((resolve) => {
        const t0 = performance.now()
        let paintedSnap = null
        let leakedFrame = null
        let done = false
        const inspect = () => {
          const repoName = document.querySelector('#repoName')?.textContent || ''
          const branch = document.querySelector('#branchLine .branch-chip .ellipsis')?.textContent || ''
          const mainText = document.querySelector('#main')?.textContent || ''
          const changesBadge = document.querySelector('.badge.tb-changes')?.textContent?.trim() || null
          const stashBadge = document.querySelector('.badge.tb-stash')?.textContent?.trim() || null
          const hasSkel = Boolean(document.querySelector('#main .repo-loading'))
          const loadingBody = document.body.classList.contains('is-loading-repo')
          const hasB = repoName === 'y1-repo-b' || branch === 'branch-b-y1' || mainText.includes('Y1-B commit')
          const hasA = repoName === 'y1-repo-a' || branch === 'branch-a-y1' || mainText.includes('Y1-A commit') || stashBadge !== null || changesBadge === '2'
          if (hasB) paintedSnap ||= { repoName, branch, hasSkel, changesBadge }
          if (hasSkel && (hasA || hasB || changesBadge !== null || stashBadge !== null)) {
            leakedFrame ||= { repoName, branch, hasA, hasB, changesBadge, stashBadge }
          }
          if (hasSkel && loadingBody) {
            done = true
            resolve({ toSkeletonMs: Math.round(performance.now() - t0), paintedSnap, leakedFrame, repoName, branch, hasA, hasB, changesBadge, stashBadge })
            return
          }
          if (hasB || performance.now() - t0 >= 2000) {
            done = true
            resolve({ timedOut: !hasSkel, toSkeletonMs: Math.round(performance.now() - t0), paintedSnap, leakedFrame, repoName, branch, hasA, hasB, changesBadge, stashBadge })
            return
          }
          requestAnimationFrame(inspect)
        }
        window.__emitOrca('workspace.changed')
        requestAnimationFrame(inspect)
      }))
      if (skelMeasured.paintedSnap) throw new Error('Y1 painted B snapshot on switch instead of skeleton: ' + JSON.stringify(skelMeasured.paintedSnap))
      if (skelMeasured.timedOut) throw new Error('Y1 did not show loading skeleton on switch: ' + JSON.stringify(skelMeasured))
      if (gateReleased) throw new Error('Y1 gate released before skeleton appeared')
      if (skelMeasured.leakedFrame || skelMeasured.hasA || skelMeasured.hasB || skelMeasured.changesBadge !== null || skelMeasured.stashBadge !== null) {
        throw new Error('Y1 skeleton leaked A or B data while held: ' + JSON.stringify(skelMeasured))
      }

      // While B's answers are still held, status and refs entered the worker
      await withDeadline(bothEntered, 'Y1 background refresh started status and refs for B', 3000)

      // Release B's gate and measure time from release to B's first fresh paint
      const freshPromise = page.evaluate(() => new Promise((resolve) => {
        const t0 = performance.now()
        let leakedFrame = null
        let done = false
        const inspect = () => {
          const repoName = document.querySelector('#repoName')?.textContent || ''
          const branch = document.querySelector('#branchLine .branch-chip .ellipsis')?.textContent || ''
          const main = document.querySelector('#main')
          const mainText = main?.textContent || ''
          const changesBadge = document.querySelector('.badge.tb-changes')?.textContent?.trim() || null
          const stashBadge = document.querySelector('.badge.tb-stash')?.textContent?.trim() || null
          const hasSkel = Boolean(document.querySelector('#main .repo-loading'))
          const hasABranch = branch === 'branch-a-y1'
          const hasACommit = mainText.includes('Y1-A commit')
          const hasBHeader = repoName === 'y1-repo-b'
          const hasBBranch = branch === 'branch-b-y1'
          const hasBFresh = mainText.includes('Y1-B fresh after snap')
          if ((hasBHeader || hasBBranch || hasBFresh) && (hasABranch || hasACommit || stashBadge !== null || changesBadge === '2')) {
            leakedFrame ||= { repoName, branch, hasABranch, hasACommit, changesBadge, stashBadge }
          }
          if (hasBHeader && hasBBranch && hasBFresh && !hasSkel) {
            done = true
            resolve({
              freshPaintMs: Math.round(performance.now() - t0),
              leakedFrame,
              repoName,
              branch,
              hasABranch,
              hasACommit,
              changesBadge,
              stashBadge,
              activeTab: document.querySelector('.tab.active')?.textContent?.trim() || '',
              scrollTop: Math.round(main?.scrollTop || 0),
              openSelected: Boolean(document.querySelector('#main .commit-row.selected')?.textContent?.includes('Y1-B commit 18')),
              hasInline: Boolean(document.querySelector('#main .commit-inline'))
            })
            return
          }
          if (!done && performance.now() - t0 < 5000) requestAnimationFrame(inspect)
          else if (!done) resolve({ timedOut: true, freshPaintMs: Math.round(performance.now() - t0), leakedFrame })
        }
        requestAnimationFrame(inspect)
      }))
      releaseB()
      releaseB = null
      gitGate = null
      const freshMeasured = await freshPromise
      console.log(`      Y1 measured: toSkeleton=${skelMeasured.toSkeletonMs} ms, releaseToFreshPaint=${freshMeasured.freshPaintMs} ms`)
      if (freshMeasured.timedOut) throw new Error('Y1 timed out waiting for B fresh paint')
      if (freshMeasured.leakedFrame) throw new Error('Y1 A leaked under B in a frame: ' + JSON.stringify(freshMeasured.leakedFrame))
      if (freshMeasured.hasABranch || freshMeasured.hasACommit || freshMeasured.stashBadge !== null || freshMeasured.changesBadge !== '1') {
        throw new Error('Y1 bad isolation on fresh paint: ' + JSON.stringify(freshMeasured))
      }
      if (!freshMeasured.activeTab.includes('History') || freshMeasured.scrollTop < 100 || !freshMeasured.openSelected || !freshMeasured.hasInline) {
        throw new Error('Y1 remembered tab/scroll/open commit not restored after answer: ' + JSON.stringify(freshMeasured))
      }

      // quickSwitch after fresh load shows B's real fresh branch
      await page.evaluate(() => document.querySelector('#branchLine .branch-chip')?.click())
      await until(() => page.$eval('.menu', (m) => m.textContent.includes('fresh-branch-b')).catch(() => false), 'Y1 quickSwitch showed B real fresh branch', 4000)
      await page.keyboard.press('Escape')

      // Switch to B's Changes tab: skeleton while status held, then B's own file stages in B (not A)
      await clickTab('Changes')
      await until(() => page.$eval('#main', (e) => e.textContent.includes('b1.txt')).catch(() => false), 'Y1 B Changes shown')
      activeY1 = repoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'y1-repo-a').catch(() => false), 'Y1 back to A before action check')
      let onB2Status
      const b2StatusEntered = new Promise((r) => (onB2Status = r))
      const b2Gate = new Promise((r) => (releaseB2 = r))
      gitGate = async (input) => {
        if (input?.repo === repoB && (input.op === 'status' || input.op === 'refs')) {
          if (input.op === 'status') onB2Status()
          await b2Gate
        }
      }
      activeY1 = repoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(b2StatusEntered, 'Y1 B status held before Changes load', 3000)
      await until(() => page.$('#main .repo-loading').then(Boolean), 'Y1 skeleton shown before B Changes answers', 3000)
      const heldChangesText = await page.$eval('#main', (e) => e.textContent || '')
      if (heldChangesText.includes('a1.txt') || heldChangesText.includes('b1.txt')) {
        throw new Error('Y1 Changes leaked A or B snapshot while held: ' + heldChangesText.slice(0, 120))
      }
      releaseB2()
      releaseB2 = null
      gitGate = null
      await until(() => page.$eval('#main', (e) => e.textContent.includes('b1.txt') && !e.textContent.includes('a1.txt')).catch(() => false), 'Y1 B Changes loaded after release', 4000)
      await page.evaluate(() => {
        const row = [...document.querySelectorAll('#main .item')].find((r) => r.textContent.includes('b1.txt'))
        row?.querySelector('button[title="Stage"], button[aria-label="Stage"]')?.click()
      })
      await until(() => gIn(repoB, 'diff', '--cached', '--name-only').includes('b1.txt'), 'Y1 stage acted on B real repo', 4000)
      if (gIn(repoA, 'diff', '--cached', '--name-only')) throw new Error('Y1 stage touched repo A')
      await until(() => page.evaluate(() => !document.querySelector('.loading')), 'Y1 stage finished', 4000)

      // Repository without a snapshot still shows the loading skeleton
      let onCStatus
      const cStatusEntered = new Promise((r) => (onCStatus = r))
      const cGate = new Promise((r) => (releaseC = r))
      gitGate = async (input) => {
        if (input?.repo === repoC && input.op === 'status') {
          onCStatus()
          await cGate
        }
      }
      activeY1 = repoC
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(cStatusEntered, 'Y1 C status entered', 3000)
      await until(() => page.$('.repo-loading').then(Boolean), 'Y1 skeleton shown for repo without snapshot', 3000)
      releaseC()
      releaseC = null
      gitGate = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'y1-repo-c').catch(() => false), 'Y1 C loaded after gate release', 4000)
      if (await page.$('.repo-loading')) throw new Error('Y1 skeleton remained after C loaded')

      // Pipelines and MR / PR tabs show skeleton while git is held, then draw from worker's cached answer with nothing of A
      let pipeCallsY1 = 0
      let pipeTitleY1 = 'Y1 worker pipe v1'
      pipelinesOverride = () => (pipeCallsY1++, pipeAnswer([pipeItem(9981, { title: pipeTitleY1 })], { cache: { at: Date.now() - 1000, interval: 15000, failed: false, fromCache: true, stored: true } }))
      pipeWatchOverride = () => ({ ok: true, at: Date.now() - 1000, known: true })
      activeY1 = repoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'y1-repo-b').catch(() => false), 'Y1 B loaded for pipelines check')
      await clickTab('Pipelines')
      await until(() => page.$eval('.pipes-tab', (e) => e.textContent.includes('Y1 worker pipe v1')).catch(() => false), 'Y1 B pipelines v1 drawn')
      activeY1 = repoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#main', (e) => e.textContent.includes('Y1-A commit 5')).catch(() => false), 'Y1 A loaded before pipelines switch')

      pipeTitleY1 = 'Y1 worker pipe v2'
      const beforePipeCalls = pipeCallsY1
      let onB3Status
      const b3StatusEntered = new Promise((r) => (onB3Status = r))
      const b3Gate = new Promise((r) => (releaseB3 = r))
      gitGate = async (input) => {
        if (input?.repo === repoB && (input.op === 'status' || input.op === 'refs')) {
          if (input.op === 'status') onB3Status()
          await b3Gate
        }
      }
      activeY1 = repoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(b3StatusEntered, 'Y1 B3 status entered', 3000)
      await until(() => page.$('#main .repo-loading').then(Boolean), 'Y1 B pipelines skeleton while git held', 3000)
      releaseB3()
      releaseB3 = null
      gitGate = null
      await until(() => page.$eval('#main', (e) => e.textContent.includes('Y1 worker pipe v2') && !e.textContent.includes('Y1-A commit')).catch(() => false), 'Y1 B pipelines drawn from worker after git answered', 3000)
      if (pipeCallsY1 <= beforePipeCalls) throw new Error('Y1 Pipelines did not ask worker on switch')

      let rvCallsY1 = 0
      let rvTitleY1 = 'Y1 worker MR v1'
      reviewsOverride = () => (rvCallsY1++, rvAnswer([rvItem(9982, { title: rvTitleY1 })], { cache: { at: Date.now() - 1000, interval: 180000, failed: false, fromCache: true } }))
      await clickTab('MR / PR')
      await until(() => page.$eval('.reviews', (e) => e.textContent.includes('Y1 worker MR v1')).catch(() => false), 'Y1 B MR v1 drawn')
      activeY1 = repoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#main', (e) => e.textContent.includes('Y1-A commit 5')).catch(() => false), 'Y1 A loaded before reviews switch')

      rvTitleY1 = 'Y1 worker MR v2'
      const beforeRvCalls = rvCallsY1
      let onB4Status
      const b4StatusEntered = new Promise((r) => (onB4Status = r))
      const b4Gate = new Promise((r) => (releaseB4 = r))
      gitGate = async (input) => {
        if (input?.repo === repoB && (input.op === 'status' || input.op === 'refs')) {
          if (input.op === 'status') onB4Status()
          await b4Gate
        }
      }
      activeY1 = repoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(b4StatusEntered, 'Y1 B4 status entered', 3000)
      await until(() => page.$('#main .repo-loading').then(Boolean), 'Y1 B reviews skeleton while git held', 3000)
      releaseB4()
      releaseB4 = null
      gitGate = null
      await until(() => page.$eval('#main', (e) => e.textContent.includes('Y1 worker MR v2') && !e.textContent.includes('Y1-A commit')).catch(() => false), 'Y1 B reviews drawn from worker after git answered', 3000)
      if (rvCallsY1 <= beforeRvCalls) throw new Error('Y1 MR / PR did not ask worker on switch')
    } finally {
      clearTimeout(bDelayTimer)
      releaseB?.()
      releaseB2?.()
      releaseC?.()
      releaseB3?.()
      releaseB4?.()
      gitGate = null
      reviewsOverride = null
      pipelinesOverride = null
      pipeWatchOverride = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        for (const it of window.__y1Paused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__y1Paused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [snapKey(repoA), snapKey(repoB), snapKey(repoC), viewKey(repoA), viewKey(repoB), viewKey(repoC)]).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'Y1 restored app', 5000).catch(() => {})
    }
  })

  await step('Y2 focus follow: follows at once on becoming shown, on window focus, and when an overlay, menu or busy action unblocks a queued workspace.changed', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    let targetY2 = repo
    let releaseFetch1 = null
    let releaseFetch2 = null
    let onY2Resolve = null
    // Pause the 5-second followFocus fallback timer so no periodic tick can mask a missing immediate follow
    await page.evaluate(() => {
      window.__y2OrigIW = Object.getOwnPropertyDescriptor(window, 'innerWidth')
      window.__y2Paused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__y2Paused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => {
        onY2Resolve?.()
        return {
          focused: targetY2,
          workspaces: [
            { name: 'main', branch: 'main', path: repo },
            { name: 'other', branch: 'main', path: repo2 }
          ]
        }
      }
      const switchToApp = async () => {
        targetY2 = repo
        await page.evaluate(() => window.__emitOrca('workspace.changed'))
        await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'Y2 reset to app', 4000)
      }
      const probeFollow = async (expectedName, trigger, deadlineMs = 800) => {
        const t0 = Date.now()
        let onRes
        const resolveArrived = new Promise((r) => (onRes = r))
        onY2Resolve = () => {
          onY2Resolve = null
          onRes()
        }
        const domMutated = page.evaluate(
          (want, ms) =>
            new Promise((resolve, reject) => {
              const tStart = performance.now()
              let skelMs = null
              const el = document.querySelector('#repoName')
              const main = document.querySelector('#main')
              if (!el || !main) return reject(new Error('missing #repoName or #main'))
              if (el.textContent === want) return resolve({ skelMs: 0 })
              const finish = () => {
                clearTimeout(timer)
                obs.disconnect()
                mainObs.disconnect()
                resolve({ skelMs })
              }
              const timer = setTimeout(() => (obs.disconnect(), mainObs.disconnect(), reject(new Error('timeout'))), ms)
              const mainObs = new MutationObserver(() => {
                if (skelMs === null && main.querySelector('.repo-loading')) skelMs = Math.round(performance.now() - tStart)
              })
              mainObs.observe(main, { childList: true })
              const obs = new MutationObserver(() => {
                if (el.textContent === want) finish()
              })
              obs.observe(el, { childList: true, characterData: true, subtree: true })
            }),
          expectedName,
          deadlineMs
        )
        try {
          await trigger()
          const [, dom] = await withDeadline(Promise.all([resolveArrived, domMutated]), `Y2 follow ${expectedName}`, deadlineMs)
          return { ok: true, skelMs: dom.skelMs, ms: Date.now() - t0 }
        } catch {
          domMutated.catch(() => {})
          onY2Resolve = null
          return { ok: false, skelMs: null, ms: Date.now() - t0 }
        }
      }

      const verdicts = {}

      // 1. Hidden via visibilityState -> workspace switched while hidden -> shown via visibilitychange (no focus event)
      await switchToApp()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      targetY2 = repo2
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await syncBridge('Y2 hidden visibilitychange bridge')
      if ((await page.$eval('#repoName', (e) => e.textContent)) !== 'app') throw new Error('Y2 switched while hidden (visibilityState)')
      verdicts.visibilityShown = await probeFollow('other', () =>
        page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
          document.dispatchEvent(new Event('visibilitychange'))
        })
      )

      // 1b. Hidden via visibilityState -> workspace switched WITHOUT workspace.changed -> shown via visibilitychange
      await switchToApp()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      targetY2 = repo2
      await syncBridge('Y2 hidden no-event bridge')
      if ((await page.$eval('#repoName', (e) => e.textContent)) !== 'app') throw new Error('Y2 switched while hidden without event')
      verdicts.visibilityShownNoEvent = await probeFollow('other', () =>
        page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
          document.dispatchEvent(new Event('visibilitychange'))
        })
      )

      // 2. Hidden via 0-width ResizeObserver -> workspace switched while shrunk -> restored via ResizeObserver (no visibilitychange, no focus)
      await switchToApp()
      await page.evaluate(() => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => 0 })
      })
      await page.setViewport({ width: 338, height: 820 })
      await twoFrames()
      targetY2 = repo2
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await syncBridge('Y2 shrunk workspace.changed bridge')
      if ((await page.$eval('#repoName', (e) => e.textContent)) !== 'app') throw new Error('Y2 switched while shrunk to 0 width')
      verdicts.resizeShown = await probeFollow('other', async () => {
        await page.evaluate(() => {
          if (window.__y2OrigIW) Object.defineProperty(window, 'innerWidth', window.__y2OrigIW)
          else delete window.innerWidth
        })
        await page.setViewport({ width: 340, height: 820 })
        await twoFrames()
      })

      // 3. Window focus follows at once even without workspace.changed
      await switchToApp()
      targetY2 = repo2
      verdicts.windowFocus = await probeFollow('other', () => page.evaluate(() => window.dispatchEvent(new Event('focus'))))

      // 4. Overlay blocks workspace.changed, then closing overlay follows at once
      await switchToApp()
      await page.keyboard.down('Control')
      await page.keyboard.press('Period')
      await page.keyboard.up('Control')
      await until(() => page.$('.overlay').then(Boolean), 'Y2 overlay opened', 2000)
      targetY2 = repo2
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await syncBridge('Y2 overlay blocked bridge')
      if ((await page.$eval('#repoName', (e) => e.textContent)) !== 'app') throw new Error('Y2 switched while overlay was open')
      verdicts.overlayClosed = await probeFollow('other', async () => {
        await page.keyboard.press('Escape')
        await until(() => page.$('.overlay').then((x) => !x), 'Y2 overlay closed', 2000)
      })

      // 5. Menu blocks workspace.changed, then closing menu follows at once
      await switchToApp()
      await page.evaluate(() => document.querySelector('#toolbar [data-op="pull"]')?.click())
      await until(() => page.$('.menu').then(Boolean), 'Y2 menu opened', 2000)
      targetY2 = repo2
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await syncBridge('Y2 menu blocked bridge')
      if ((await page.$eval('#repoName', (e) => e.textContent)) !== 'app') throw new Error('Y2 switched while menu was open')
      verdicts.menuClosed = await probeFollow('other', async () => {
        await page.keyboard.press('Escape')
        await until(() => page.$('.menu').then((x) => !x), 'Y2 menu closed', 2000)
      })

      // 6. Busy action blocks workspace.changed, then finishing busy action follows at once
      await switchToApp()
      let onFetch1
      const fetch1Entered = new Promise((r) => (onFetch1 = r))
      const fetch1Gate = new Promise((r) => (releaseFetch1 = r))
      gitGate = async (input) => {
        if (input?.op === 'fetch' && input?.repo === repo) {
          onFetch1()
          await fetch1Gate
        }
      }
      await page.evaluate(() => document.querySelector('#toolbar [data-op="fetch"]')?.click())
      await withDeadline(fetch1Entered, 'Y2 fetch1 entered', 3000)
      targetY2 = repo2
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await syncBridge('Y2 busy blocked bridge')
      if ((await page.$eval('#repoName', (e) => e.textContent)) !== 'app') throw new Error('Y2 switched while busy')
      verdicts.busyEnded = await probeFollow('other', () => {
        gitGate = null
        releaseFetch1()
        releaseFetch1 = null
      }, 1500)

      // 7. Clicking a menu action while workspace.changed was queued runs that action on repo A first, then switches to B
      await switchToApp()
      let fetch2Repo = null
      let onFetch2
      const fetch2Entered = new Promise((r) => (onFetch2 = r))
      const fetch2Gate = new Promise((r) => (releaseFetch2 = r))
      gitGate = async (input) => {
        if (input?.op === 'fetch') {
          fetch2Repo = input.repo
          onFetch2()
          await fetch2Gate
        }
      }
      await page.evaluate(() => document.querySelector('#toolbar [data-op="pull"]')?.click())
      await until(() => page.$('.menu').then(Boolean), 'Y2 menu2 opened', 2000)
      targetY2 = repo2
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await syncBridge('Y2 menu2 queued bridge')
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Fetch all'))?.click())
      await withDeadline(fetch2Entered, 'Y2 fetch2 entered from menu', 3000)
      if (fetch2Repo !== repo) throw new Error(`Y2 menu action ran on wrong repo: ${fetch2Repo}`)
      if ((await page.$eval('#repoName', (e) => e.textContent)) !== 'app') throw new Error('Y2 switched mid-menu-action')
      verdicts.menuActionThenFollow = await probeFollow('other', () => {
        gitGate = null
        releaseFetch2()
        releaseFetch2 = null
      }, 1500)

      console.log('      Y2 probe verdicts: ' + JSON.stringify(verdicts))
      const failed = Object.entries(verdicts).filter(([, v]) => !v.ok).map(([k]) => k)
      if (failed.length) throw new Error('Y2 did not follow at once for: ' + failed.join(', '))
    } finally {
      releaseFetch1?.()
      releaseFetch2?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      await page.evaluate(() => {
        if (window.__y2OrigIW) Object.defineProperty(window, 'innerWidth', window.__y2OrigIW)
        delete window.__y2OrigIW
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
        for (const it of window.__y2Paused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__y2Paused5s
      }).catch(() => {})
      await page.setViewport({ width: 340, height: 820 }).catch(() => {})
      focusedRepo = repo
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'Y2 restored app', 5000).catch(() => {})
    }
  })

  await step('N1 action repo isolation: multi-step commit stays on A through confirm and stageAll, fetch toast uses A status, post-lookup recheck holds switch, quickSwitch stays on A, and follow runs only after completion', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const n1Origin = path.join(root, 'n1-origin.git')
    const n1RepoA = path.join(root, 'n1-repo-a')
    const n1RepoB = path.join(root, 'n1-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', n1Origin])
    mkdirSync(n1RepoA, { recursive: true })
    mkdirSync(n1RepoB, { recursive: true })
    gIn(n1RepoA, 'init', '-q', '-b', 'feat-a-n1')
    writeFileSync(path.join(n1RepoA, 'a.txt'), 'init A\n')
    gIn(n1RepoA, 'add', '.')
    gIn(n1RepoA, 'commit', '-qm', 'N1-A initial')
    gIn(n1RepoA, 'branch', 'other-branch-a')
    gIn(n1RepoA, 'remote', 'add', 'origin', n1Origin)
    gIn(n1RepoA, 'push', '-qu', 'origin', 'feat-a-n1')
    writeFileSync(path.join(n1RepoA, 'a.txt'), 'unstaged change A\n')

    gIn(n1RepoB, 'init', '-q', '-b', 'branch-b-n1')
    writeFileSync(path.join(n1RepoB, 'b.txt'), 'init B\n')
    gIn(n1RepoB, 'add', '.')
    gIn(n1RepoB, 'commit', '-qm', 'N1-B initial')
    gIn(n1RepoB, 'branch', 'other-branch-b')
    writeFileSync(path.join(n1RepoB, 'b-staged.txt'), 'staged in B\n')
    gIn(n1RepoB, 'add', 'b-staged.txt')

    let activeN1 = n1RepoB
    let releaseStage = null
    let releaseFetch = null
    let releaseAfterFetchStatus = null
    let releaseResolveHold = null
    let releaseFetch3 = null
    let releaseQsRefs = null
    let holdResolveOnce = null
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    // Pause the 5-second followFocus fallback timer so "followed after the action" cannot be met by the tick
    await page.evaluate(() => {
      window.__n1Paused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__n1Paused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => {
        if (holdResolveOnce) {
          const fn = holdResolveOnce
          holdResolveOnce = null
          await fn()
        }
        return {
          focused: activeN1,
          workspaces: [
            { name: 'n1-repo-a', branch: 'feat-a-n1', path: n1RepoA },
            { name: 'n1-repo-b', branch: 'branch-b-n1', path: n1RepoB }
          ]
        }
      }

      // Seed snapshots for B and A on Changes tab
      await clickTab('Changes')
      activeN1 = n1RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n1-repo-b').catch(() => false), 'N1 seed B')
      await clickTab('Changes')
      await until(() => page.$eval('#main', (e) => e.textContent.includes('b-staged.txt')).catch(() => false), 'N1 seed B changes')
      await until(() => page.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.status), snapKey(n1RepoB)), 'N1 B snap stored')

      activeN1 = n1RepoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n1-repo-a').catch(() => false), 'N1 seed A')
      await clickTab('Changes')
      await until(() => page.$eval('#main', (e) => e.textContent.includes('a.txt')).catch(() => false), 'N1 seed A changes')
      await until(() => page.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.status), snapKey(n1RepoA)), 'N1 A snap stored')

      // (i) Unstaged change + typed message on A -> Nothing staged confirm open -> workspace.changed to B -> Stage all & commit with stageAll held
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        ta.value = 'N1 commit meant for A'
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await page.evaluate(() => document.querySelector('#main .commit-box .btn.primary')?.click())
      await until(() => page.$eval('.overlay .dialog', (d) => d.textContent.includes('Stage all')).catch(() => false), 'N1 Nothing staged confirm open', 3000)

      const commitReqs = []
      let onStageEntered
      const stageEntered = new Promise((r) => (onStageEntered = r))
      const stageGate = new Promise((r) => (releaseStage = r))
      gitGate = async (input) => {
        if (input?.op === 'stageAll') {
          onStageEntered()
          await stageGate
        } else if (input?.op === 'commit') {
          commitReqs.push({ repo: input.repo, message: input.args?.message })
        }
      }

      activeN1 = n1RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await syncBridge('N1 workspace.changed during confirm')

      await page.evaluate(() => [...document.querySelectorAll('.overlay .btn')].find((b) => b.textContent.includes('Stage all'))?.click())
      await withDeadline(stageEntered, 'N1 stageAll entered', 3000)
      await twoFrames()
      await syncBridge('N1 during held stageAll')
      const repoDuringStage = await page.$eval('#repoName', (e) => e.textContent)
      if (repoDuringStage !== 'n1-repo-a') {
        failures.push(`(i) switched to ${repoDuringStage} while stageAll was still running`)
      }
      releaseStage()
      releaseStage = null
      await until(() => commitReqs.length > 0, 'N1 commit request sent', 4000)
      gitGate = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n1-repo-b').catch(() => false), 'N1 followed to B after commit ended', 4000)
      if (commitReqs[0].repo !== n1RepoA) {
        failures.push(`(i) commit request carried wrong repo: ${commitReqs[0].repo} (expected ${n1RepoA})`)
      }
      if (gIn(n1RepoA, 'log', '-1', '--pretty=%s') !== 'N1 commit meant for A') {
        failures.push(`(i) repo A HEAD was not committed: ${gIn(n1RepoA, 'log', '-1', '--pretty=%s')}`)
      }
      if (gIn(n1RepoB, 'log', '-1', '--pretty=%s') !== 'N1-B initial') {
        failures.push(`(i) repo B was wrongly committed: ${gIn(n1RepoB, 'log', '-1', '--pretty=%s')}`)
      }

      // (ii) Fetch on A held -> workspace.changed to B -> release fetch, hold post-fetch status -> toast must be computed from A, then follow to B
      activeN1 = n1RepoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n1-repo-a').catch(() => false), 'N1 back to A for fetch check', 4000)
      await until(() => page.$eval('#main', (e) => !e.textContent.includes('a.txt')).catch(() => false), 'N1 A clean after commit', 4000)
      await page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((t) => t.remove()))

      let onFetchEntered
      let onPostFetchStatus
      const fetchEntered = new Promise((r) => (onFetchEntered = r))
      const fetchGate = new Promise((r) => (releaseFetch = r))
      const postFetchStatusEntered = new Promise((r) => (onPostFetchStatus = r))
      const postFetchStatusGate = new Promise((r) => (releaseAfterFetchStatus = r))
      let holdNextStatusA = false
      gitGate = async (input) => {
        if (input?.op === 'fetch' && input?.repo === n1RepoA) {
          onFetchEntered()
          await fetchGate
          holdNextStatusA = true
        } else if (holdNextStatusA && input?.op === 'status' && input?.repo === n1RepoA) {
          holdNextStatusA = false
          onPostFetchStatus()
          await postFetchStatusGate
        }
      }

      await page.evaluate(() => document.querySelector('#toolbar [data-op="fetch"]')?.click())
      await withDeadline(fetchEntered, 'N1 fetch entered', 3000)
      activeN1 = n1RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await syncBridge('N1 workspace.changed during fetch')

      releaseFetch()
      releaseFetch = null
      await withDeadline(postFetchStatusEntered, 'N1 post-fetch refresh status entered', 3000)
      await twoFrames()
      await syncBridge('N1 during post-fetch refreshAll')
      const repoDuringRefresh = await page.$eval('#repoName', (e) => e.textContent)
      if (repoDuringRefresh !== 'n1-repo-a') {
        failures.push(`(ii) switched to ${repoDuringRefresh} before run() finished refreshAll and toast`)
      }

      releaseAfterFetchStatus()
      releaseAfterFetchStatus = null
      gitGate = null
      await until(() => page.$$eval('#toasts .toast', (ts) => ts.some((t) => /Fetched/i.test(t.textContent))).catch(() => false), 'N1 fetch toast shown', 4000)
      const fetchToasts = await page.$$eval('#toasts .toast', (ts) => ts.map((t) => t.textContent.trim()))
      if (!fetchToasts.some((t) => /already up to date/i.test(t)) || fetchToasts.some((t) => /no remote branch/i.test(t))) {
        failures.push(`(ii) fetch toast computed from wrong repo: ${JSON.stringify(fetchToasts)}`)
      }
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n1-repo-b').catch(() => false), 'N1 followed to B after fetch completed', 4000)

      // (iii) Hold repo.resolve while an action starts: post-lookup re-check refuses to switch until the action finishes
      activeN1 = n1RepoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n1-repo-a').catch(() => false), 'N1 back to A for post-lookup check', 4000)
      await syncBridge('N1 settled on A for post-lookup check')

      let onResolveEntered
      const resolveEntered = new Promise((r) => (onResolveEntered = r))
      const resolveGate = new Promise((r) => (releaseResolveHold = r))
      holdResolveOnce = async () => {
        onResolveEntered()
        await resolveGate
      }
      let onFetch3Entered
      const fetch3Entered = new Promise((r) => (onFetch3Entered = r))
      const fetch3Gate = new Promise((r) => (releaseFetch3 = r))
      gitGate = async (input) => {
        if (input?.op === 'fetch' && input?.repo === n1RepoA) {
          onFetch3Entered()
          await fetch3Gate
        }
      }
      activeN1 = n1RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(resolveEntered, 'N1 repo.resolve entered', 3000)
      // Start fetch on A while repo.resolve is still in flight
      await page.evaluate(() => document.querySelector('#toolbar [data-op="fetch"]')?.click())
      await withDeadline(fetch3Entered, 'N1 fetch3 entered while resolve held', 3000)
      // Release repo.resolve now: post-lookup re-check must refuse switch while fetch3 holds follow
      releaseResolveHold()
      releaseResolveHold = null
      await twoFrames()
      await syncBridge('N1 after resolve released during fetch3')
      const repoAfterResolve = await page.$eval('#repoName', (e) => e.textContent)
      if (repoAfterResolve !== 'n1-repo-a') {
        failures.push(`(iii) post-lookup re-check failed: switched to ${repoAfterResolve} while fetch was running`)
      }
      releaseFetch3()
      releaseFetch3 = null
      gitGate = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n1-repo-b').catch(() => false), 'N1 followed to B after fetch3 completed', 4000)

      // (iv) quickSwitch: refs held, workspace.changed to B, release, pick a branch: no checkout request carries B
      activeN1 = n1RepoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n1-repo-a').catch(() => false), 'N1 back to A for quickSwitch check', 4000)
      await syncBridge('N1 settled on A for quickSwitch')

      let onQsRefs
      const qsRefsEntered = new Promise((r) => (onQsRefs = r))
      const qsRefsGate = new Promise((r) => (releaseQsRefs = r))
      const checkoutReqs = []
      let holdQsRefsOnce = true
      gitGate = async (input) => {
        if (holdQsRefsOnce && input?.op === 'refs' && input?.repo === n1RepoA) {
          holdQsRefsOnce = false
          onQsRefs()
          await qsRefsGate
        } else if (input?.op === 'checkout') {
          checkoutReqs.push({ repo: input.repo, ref: input.args?.ref })
        }
      }
      await page.evaluate(() => document.querySelector('#branchLine .branch-chip')?.click())
      await withDeadline(qsRefsEntered, 'N1 quickSwitch refs entered', 3000)
      activeN1 = n1RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await twoFrames()
      await syncBridge('N1 workspace.changed during quickSwitch refs')
      const repoDuringQs = await page.$eval('#repoName', (e) => e.textContent)
      if (repoDuringQs !== 'n1-repo-a') {
        failures.push(`(iv) switched to ${repoDuringQs} while quickSwitch refs was held`)
      }
      releaseQsRefs()
      releaseQsRefs = null
      await until(() => page.$eval('.menu', (m) => m.textContent.includes('other-branch-a')).catch(() => false), 'N1 quickSwitch menu opened with A branch', 3000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('other-branch-a'))?.click())
      await until(() => checkoutReqs.length > 0 || page.$('.overlay').then(Boolean), 'N1 quickSwitch checkout sent or dialog opened', 4000)
      gitGate = null
      if (!checkoutReqs.length && (await page.$('.overlay'))) {
        failures.push('(iv) quickSwitch checkout ran on wrong dirty repo and opened checkout dialog')
        await page.keyboard.press('Escape')
      } else {
        if (checkoutReqs.some((r) => r.repo !== n1RepoA)) {
          failures.push(`(iv) checkout request carried wrong repo: ${JSON.stringify(checkoutReqs)}`)
        }
        await until(() => page.$eval('#repoName', (e) => e.textContent === 'n1-repo-b').catch(() => false), 'N1 followed to B after quickSwitch checkout ended', 4000)
        if (gIn(n1RepoA, 'branch', '--show-current') !== 'other-branch-a') {
          failures.push(`(iv) repo A did not switch to other-branch-a: ${gIn(n1RepoA, 'branch', '--show-current')}`)
        }
        if (gIn(n1RepoB, 'branch', '--show-current') !== 'branch-b-n1') {
          failures.push(`(iv) repo B branch was changed: ${gIn(n1RepoB, 'branch', '--show-current')}`)
        }
      }

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseStage?.()
      releaseFetch?.()
      releaseAfterFetchStatus?.()
      releaseResolveHold?.()
      releaseFetch3?.()
      releaseQsRefs?.()
      holdResolveOnce = null
      gitGate = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        for (const it of window.__n1Paused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__n1Paused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [snapKey(n1RepoA), snapKey(n1RepoB), viewKey(n1RepoA), viewKey(n1RepoB)]).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'N1 restored app', 5000).catch(() => {})
    }
  })

  await step('N2 per-repo draft: commit message and amend flag survive switching away and back and never appear under another repo', async () => {
    let activeN2 = repo
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeN2,
        workspaces: [
          { name: 'main', branch: 'main', path: repo },
          { name: 'other', branch: 'main', path: repo2 }
        ]
      })
      activeN2 = repo
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'N2 on app')
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'N2 app commit box')
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        ta.value = 'N2 draft on A'
        ta.dispatchEvent(new Event('input', { bubbles: true }))
        const cb = document.querySelector('#main .commit-box input[type="checkbox"]')
        if (!cb.checked) cb.click()
      })
      await until(() => page.$eval('#main .commit-box input[type="checkbox"]', (c) => c.checked), 'N2 A amend checked')

      activeN2 = repo2
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'other').catch(() => false), 'N2 switched to other')
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'N2 other commit box')
      const onB = await page.evaluate(() => ({
        text: document.querySelector('#main .commit-box textarea').value,
        amend: document.querySelector('#main .commit-box input[type="checkbox"]').checked
      }))
      if (onB.text !== '' || onB.amend !== false) {
        throw new Error('N2 A draft leaked into B: ' + JSON.stringify(onB))
      }
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        ta.value = 'N2 draft on B'
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })

      activeN2 = repo
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'N2 back to app')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'N2 app commit box back')
      const backA = await page.evaluate(() => ({
        text: document.querySelector('#main .commit-box textarea').value,
        amend: document.querySelector('#main .commit-box input[type="checkbox"]').checked
      }))
      if (backA.text !== 'N2 draft on A' || backA.amend !== true) {
        throw new Error('N2 A draft or amend not restored: ' + JSON.stringify(backA))
      }

      activeN2 = repo2
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'other').catch(() => false), 'N2 back to other')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'N2 other commit box back')
      const backB = await page.evaluate(() => ({
        text: document.querySelector('#main .commit-box textarea').value,
        amend: document.querySelector('#main .commit-box input[type="checkbox"]').checked
      }))
      if (backB.text !== 'N2 draft on B' || backB.amend !== false) {
        throw new Error('N2 B draft not restored: ' + JSON.stringify(backB))
      }
    } finally {
      // Clear test drafts so subsequent checks see clean commit boxes
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        if (ta) (ta.value = ''), ta.dispatchEvent(new Event('input', { bubbles: true }))
        const cb = document.querySelector('#main .commit-box input[type="checkbox"]')
        if (cb?.checked) cb.click()
      }).catch(() => {})
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'N2 restored app', 5000).catch(() => {})
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        if (ta) (ta.value = ''), ta.dispatchEvent(new Event('input', { bubbles: true }))
        const cb = document.querySelector('#main .commit-box input[type="checkbox"]')
        if (cb?.checked) cb.click()
      }).catch(() => {})
    }
  })

  await step('N3 Follow focused workspace: paints clean loading skeleton with nothing of A left, then target repo after worker answers', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const n3RepoA = path.join(root, 'n3-repo-a')
    const n3RepoB = path.join(root, 'n3-repo-b')
    const n3RepoC = path.join(root, 'n3-repo-c')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    mkdirSync(n3RepoA, { recursive: true })
    mkdirSync(n3RepoB, { recursive: true })
    mkdirSync(n3RepoC, { recursive: true })
    gIn(n3RepoA, 'init', '-q', '-b', 'branch-a-n3')
    writeFileSync(path.join(n3RepoA, 'a1.txt'), 'A1\n')
    gIn(n3RepoA, 'add', '.')
    gIn(n3RepoA, 'commit', '-qm', 'N3-A commit 1')
    writeFileSync(path.join(n3RepoA, 'a1.txt'), 'dirty1\n')
    writeFileSync(path.join(n3RepoA, 'a2.txt'), 'dirty2\n')

    gIn(n3RepoB, 'init', '-q', '-b', 'branch-b-n3')
    writeFileSync(path.join(n3RepoB, 'b1.txt'), 'B1\n')
    gIn(n3RepoB, 'add', '.')
    gIn(n3RepoB, 'commit', '-qm', 'N3-B commit 1')

    gIn(n3RepoC, 'init', '-q', '-b', 'branch-c-n3')
    writeFileSync(path.join(n3RepoC, 'c1.txt'), 'C1\n')
    gIn(n3RepoC, 'add', '.')
    gIn(n3RepoC, 'commit', '-qm', 'N3-C commit 1')

    let activeN3 = n3RepoB
    let releaseB = null
    let releaseC = null
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeN3,
        workspaces: [
          { name: 'n3-repo-a', branch: 'branch-a-n3', path: n3RepoA, kind: 'folder' },
          { name: 'n3-repo-b', branch: 'branch-b-n3', path: n3RepoB, kind: 'folder' },
          { name: 'n3-repo-c', branch: 'branch-c-n3', path: n3RepoC, kind: 'folder' }
        ]
      })

      // Seed snapshots for B and A on History tab
      await clickTab('History')
      activeN3 = n3RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n3-repo-b').catch(() => false), 'N3 seed B')
      await clickTab('History')
      await until(() => page.$eval('#main', (e) => e.textContent.includes('N3-B commit 1')).catch(() => false), 'N3 seed B commit')
      await until(() => page.evaluate((k) => { const s = JSON.parse(localStorage.getItem(k) || 'null'); return Boolean(s?.status && s?.refs && s?.commits?.length) }, snapKey(n3RepoB)), 'N3 B snap stored')

      activeN3 = n3RepoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n3-repo-a').catch(() => false), 'N3 seed A')
      await clickTab('History')
      await until(() => page.$eval('#main', (e) => e.textContent.includes('N3-A commit 1')).catch(() => false), 'N3 seed A commit')

      // Pin A via the repository menu
      const pinMenuRepo = async (branchLabel) => {
        await page.evaluate(() => document.querySelector('#repoBtn')?.click())
        await until(() => page.$('.menu').then(Boolean), 'N3 repo menu open', 2000)
        const clicked = await page.evaluate((lbl) => {
          const btn = [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes(lbl))
          return btn ? (btn.click(), true) : false
        }, branchLabel)
        if (!clicked) throw new Error('N3 could not find menu item: ' + branchLabel)
        await until(() => page.$('.menu').then((x) => !x), 'N3 repo menu closed', 2000)
      }
      await pinMenuRepo('branch-a-n3')
      await until(() => page.evaluate(() => Boolean(JSON.parse(localStorage.getItem('gitx.pinnedRepo') || 'null'))), 'N3 pinned A')

      // Focus B (which has a snapshot) while B's status/refs are held, then choose "Follow focused workspace"
      let onStatusB
      const statusBEntered = new Promise((r) => (onStatusB = r))
      const gateB = new Promise((r) => (releaseB = r))
      gitGate = async (input) => {
        if (input?.repo === n3RepoB && (input.op === 'status' || input.op === 'refs')) {
          if (input.op === 'status') onStatusB()
          await gateB
        }
      }
      activeN3 = n3RepoB
      await pinMenuRepo('Follow focused workspace')
      await withDeadline(statusBEntered, 'N3 B status entered', 3000)
      await twoFrames()
      const skelViewB = await page.evaluate(() => ({
        hasSkel: Boolean(document.querySelector('#main .repo-loading')),
        repoName: document.querySelector('#repoName')?.textContent || '',
        branch: document.querySelector('#branchLine')?.textContent || '',
        mainText: document.querySelector('#main')?.textContent || '',
        changesBadge: document.querySelector('.badge.tb-changes')?.textContent?.trim() || null
      }))
      if (
        !skelViewB.hasSkel ||
        skelViewB.repoName.includes('n3-repo-a') ||
        skelViewB.repoName.includes('n3-repo-b') ||
        skelViewB.branch.includes('branch-a-n3') ||
        skelViewB.branch.includes('branch-b-n3') ||
        skelViewB.mainText.includes('N3-A commit') ||
        skelViewB.mainText.includes('N3-B commit') ||
        skelViewB.changesBadge !== null
      ) {
        throw new Error('N3 Follow focused did not show clean loading skeleton while held: ' + JSON.stringify(skelViewB))
      }
      releaseB()
      releaseB = null
      gitGate = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n3-repo-b').catch(() => false), 'N3 B loaded after release', 4000)
      const freshB = await page.evaluate(() => ({
        hasSkel: Boolean(document.querySelector('#main .repo-loading')),
        branch: document.querySelector('#branchLine .branch-chip .ellipsis')?.textContent || '',
        mainText: document.querySelector('#main')?.textContent || '',
        changesBadge: document.querySelector('.badge.tb-changes')?.textContent?.trim() || null
      }))
      if (freshB.hasSkel || freshB.branch !== 'branch-b-n3' || !freshB.mainText.includes('N3-B commit 1') || freshB.mainText.includes('N3-A commit') || freshB.changesBadge !== null) {
        throw new Error('N3 B did not load cleanly after release: ' + JSON.stringify(freshB))
      }

      // Pin A again, focus C (no snapshot) with status held, choose "Follow focused workspace": clean skeleton, nothing of A
      await pinMenuRepo('branch-a-n3')
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n3-repo-a').catch(() => false), 'N3 pinned A again')
      await until(() => page.$eval('#main', (e) => e.textContent.includes('N3-A commit 1')).catch(() => false), 'N3 A commit back')

      let onStatusC
      const statusCEntered = new Promise((r) => (onStatusC = r))
      const gateC = new Promise((r) => (releaseC = r))
      gitGate = async (input) => {
        if (input?.repo === n3RepoC && input.op === 'status') {
          onStatusC()
          await gateC
        }
      }
      activeN3 = n3RepoC
      await pinMenuRepo('Follow focused workspace')
      await withDeadline(statusCEntered, 'N3 C status entered', 3000)
      await twoFrames()
      const skelView = await page.evaluate(() => ({
        hasSkel: Boolean(document.querySelector('#main .repo-loading')),
        repoName: document.querySelector('#repoName')?.textContent || '',
        branch: document.querySelector('#branchLine')?.textContent || '',
        mainText: document.querySelector('#main')?.textContent || '',
        changesBadge: document.querySelector('.badge.tb-changes')?.textContent?.trim() || null
      }))
      if (!skelView.hasSkel || skelView.repoName.includes('n3-repo-a') || skelView.branch.includes('branch-a-n3') || skelView.mainText.includes('N3-A commit') || skelView.changesBadge !== null) {
        throw new Error('N3 skeleton left repository A visible: ' + JSON.stringify(skelView))
      }
      releaseC()
      releaseC = null
      gitGate = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'n3-repo-c').catch(() => false), 'N3 C loaded after release', 4000)
    } finally {
      releaseB?.()
      releaseC?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        localStorage.removeItem('gitx.pinnedRepo')
        for (const k of keys) localStorage.removeItem(k)
      }, [snapKey(n3RepoA), snapKey(n3RepoB), snapKey(n3RepoC), viewKey(n3RepoA), viewKey(n3RepoB), viewKey(n3RepoC)]).catch(() => {})
      await page.evaluate(() => {
        document.querySelector('#repoBtn')?.click()
      }).catch(() => {})
      await until(() => page.$('.menu').then(Boolean), 'N3 cleanup menu', 1500).catch(() => {})
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('.menu button')].find((x) => x.textContent.includes('Follow focused workspace'))
        if (b) b.click()
      }).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'N3 restored app', 5000).catch(() => {})
    }
  })

  await step('P1 followHold separation: refresh throwing after fetch leaves busy 0, polls running and follow working; pre-commit warning has no loading bar', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const p1Origin = path.join(root, 'p1-origin.git')
    const p1RepoA = path.join(root, 'p1-repo-a')
    const p1RepoB = path.join(root, 'p1-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', p1Origin])
    mkdirSync(p1RepoA, { recursive: true })
    mkdirSync(p1RepoB, { recursive: true })
    gIn(p1RepoA, 'init', '-q', '-b', 'main')
    writeFileSync(path.join(p1RepoA, 'a.txt'), 'A1\n')
    gIn(p1RepoA, 'add', '.')
    gIn(p1RepoA, 'commit', '-qm', 'P1-A initial')
    gIn(p1RepoA, 'remote', 'add', 'origin', p1Origin)
    gIn(p1RepoA, 'push', '-qu', 'origin', 'main')
    writeFileSync(path.join(p1RepoA, '.env'), 'DEMO=1\n')
    gIn(p1RepoA, 'add', '.env')

    gIn(p1RepoB, 'init', '-q', '-b', 'branch-b-p1')
    writeFileSync(path.join(p1RepoB, 'b.txt'), 'B1\n')
    gIn(p1RepoB, 'add', '.')
    gIn(p1RepoB, 'commit', '-qm', 'P1-B initial')

    let activeP1 = p1RepoA
    const savedGit = handlers['git']
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const errsBefore = errors.length
    const failures = []
    await page.evaluate(() => {
      window.__p1Paused = []
      for (const it of window.__allIntervals) {
        if ((it.ms === 5000 || it.ms === 4000) && !it.cleared) {
          clearInterval(it.id)
          window.__p1Paused.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeP1,
        workspaces: [
          { name: 'p1-repo-a', branch: 'main', path: p1RepoA },
          { name: 'p1-repo-b', branch: 'branch-b-p1', path: p1RepoB }
        ]
      })
      activeP1 = p1RepoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'p1-repo-a').catch(() => false), 'P1 A loaded')
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'P1 A commit box')

      // (a) Pre-commit warning open (committing directly to main): no loading bar
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        ta.value = 'P1 direct to main'
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await page.evaluate(() => document.querySelector('#main .commit-box .btn.primary')?.click())
      await until(() => page.$('.overlay .precommit').then(Boolean), 'P1 pre-commit warning dialog opened', 3000)
      const loadingDuringPrecommit = await page.evaluate(() => Boolean(document.querySelector('.loading')))
      if (loadingDuringPrecommit) failures.push('(b) loading bar shown while pre-commit warning dialog is open')
      await page.evaluate(() => [...document.querySelectorAll('.overlay .btn')].find((b) => b.textContent.includes('Go back'))?.click())
      await until(() => page.$('.overlay').then((x) => !x), 'P1 pre-commit dialog closed', 2000)

      // (b) Refresh throws once after a fetch: busy returns to 0 (no loading bar), pollStatus still runs, and a later workspace.changed is followed
      let poisonNextStatus = false
      let onPoisoned
      const poisoned = new Promise((r) => (onPoisoned = r))
      let pollStatusCount = 0
      handlers['git'] = async (input) => {
        if (input?.op === 'fetch' && input?.repo === p1RepoA) {
          const out = await savedGit(input)
          poisonNextStatus = true
          return out
        }
        if (input?.op === 'status' && input?.repo === p1RepoA) {
          if (poisonNextStatus) {
            poisonNextStatus = false
            onPoisoned()
            return { branch: 'main', oid: '0000000', files: null } // causes renderTabs() inside refreshAll() to throw
          }
          pollStatusCount++
        }
        return savedGit(input)
      }

      await page.evaluate(() => document.querySelector('#toolbar [data-op="fetch"]')?.click())
      await withDeadline(poisoned, 'P1 poisoned post-fetch status sent', 4000)
      await twoFrames()
      await syncBridge('P1 after poisoned refresh')

      const hasLoadingAfterThrow = await page.evaluate(() => Boolean(document.querySelector('.loading')))
      if (hasLoadingAfterThrow) failures.push('(a) loading bar stuck after throwing refresh (state.busy remained > 0)')

      // Trigger pollStatus (4000ms interval) and verify it still runs (not blocked by stuck state.busy)
      const pollsBefore = pollStatusCount
      await page.evaluate(() => {
        for (const it of window.__p1Paused || []) if (it.ms === 4000) it.fn()
      })
      try {
        await until(() => pollStatusCount > pollsBefore, 'P1 pollStatus ran after throwing refresh', 1200)
      } catch {
        failures.push('(a) pollStatus stayed blocked after throwing refresh')
      }

      // A later workspace.changed to B is followed at once
      activeP1 = p1RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      try {
        await until(() => page.$eval('#repoName', (e) => e.textContent === 'p1-repo-b').catch(() => false), 'P1 followed to B after throwing refresh', 1500)
      } catch {
        failures.push('(a) followFocus stayed stuck after throwing refresh')
      }
      handlers['git'] = savedGit

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      handlers['git'] = savedGit
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      // Drop only the one intentionally injected TypeError from the poisoned status reply
      for (let i = errors.length - 1; i >= errsBefore; i--) {
        if (/Cannot read properties of null.*length|null is not an object/i.test(errors[i])) errors.splice(i, 1)
      }
      const stuckBusy = await page.evaluate(() => Boolean(document.querySelector('.loading'))).catch(() => false)
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        for (const it of window.__p1Paused || []) window.setInterval(it.fn, it.ms)
        delete window.__p1Paused
        for (const k of keys) localStorage.removeItem(k)
      }, [snapKey(p1RepoA), snapKey(p1RepoB), viewKey(p1RepoA), viewKey(p1RepoB)]).catch(() => {})
      if (stuckBusy) await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {})
      else await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'P1 restored app', 5000).catch(() => {})
    }
  })

  await step('P2 choke point: F5 while Force push confirm is open stays on A, confirmed push carries A, then follows to B', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const p2Origin = path.join(root, 'p2-origin.git')
    const p2RepoA = path.join(root, 'p2-repo-a')
    const p2RepoB = path.join(root, 'p2-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', p2Origin])
    mkdirSync(p2RepoA, { recursive: true })
    mkdirSync(p2RepoB, { recursive: true })
    gIn(p2RepoA, 'init', '-q', '-b', 'main')
    writeFileSync(path.join(p2RepoA, 'a.txt'), 'A1\n')
    gIn(p2RepoA, 'add', '.')
    gIn(p2RepoA, 'commit', '-qm', 'P2-A 1')
    gIn(p2RepoA, 'remote', 'add', 'origin', p2Origin)
    gIn(p2RepoA, 'push', '-qu', 'origin', 'main')
    writeFileSync(path.join(p2RepoA, 'a.txt'), 'A2\n')
    gIn(p2RepoA, 'add', '.')
    gIn(p2RepoA, 'commit', '-qm', 'P2-A 2')

    gIn(p2RepoB, 'init', '-q', '-b', 'branch-b-p2')
    writeFileSync(path.join(p2RepoB, 'b.txt'), 'B1\n')
    gIn(p2RepoB, 'add', '.')
    gIn(p2RepoB, 'commit', '-qm', 'P2-B 1')

    let activeP2 = p2RepoB
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    await page.evaluate(() => {
      window.__p2Paused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__p2Paused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeP2,
        workspaces: [
          { name: 'p2-repo-a', branch: 'main', path: p2RepoA },
          { name: 'p2-repo-b', branch: 'branch-b-p2', path: p2RepoB }
        ]
      })
      activeP2 = p2RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'p2-repo-b').catch(() => false), 'P2 seed B')
      await until(() => page.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.status), snapKey(p2RepoB)), 'P2 B snap')

      activeP2 = p2RepoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'p2-repo-a').catch(() => false), 'P2 seed A')
      await until(() => page.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.status), snapKey(p2RepoA)), 'P2 A snap')

      // Open Push menu -> Force push (with lease)... -> confirm overlay opens on A
      await page.evaluate(() => document.querySelector('#toolbar [data-op="push"]')?.click())
      await until(() => page.$('.menu').then(Boolean), 'P2 push menu opened', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Force push'))?.click())
      await until(() => page.$eval('.overlay .dialog', (d) => d.textContent.includes('Force push?')).catch(() => false), 'P2 Force push confirm open', 2000)

      // workspace.changed to B arrives, then user presses F5
      activeP2 = p2RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      let onStatusAfterF5
      const statusAfterF5 = new Promise((r) => (onStatusAfterF5 = r))
      const pushReqs = []
      gitGate = async (input) => {
        if (input?.op === 'status') onStatusAfterF5?.()
        if (input?.op === 'push') pushReqs.push({ repo: input.repo, args: input.args })
      }
      await page.keyboard.press('F5')
      await withDeadline(statusAfterF5, 'P2 F5 refresh status ran', 3000)
      await twoFrames()
      await syncBridge('P2 after F5')

      const repoAfterF5 = await page.$eval('#repoName', (e) => e.textContent)
      if (repoAfterF5 !== 'p2-repo-a') {
        failures.push(`F5 switched header behind open Force push confirm to ${repoAfterF5}`)
      }

      // Confirm Force push: push request must carry A, then panel follows to B
      await page.evaluate(() => [...document.querySelectorAll('.overlay .btn')].find((b) => b.textContent.trim() === 'Force push')?.click())
      await until(() => pushReqs.length > 0, 'P2 force push request sent', 4000)
      gitGate = null
      if (pushReqs[0].repo !== p2RepoA || !pushReqs[0].args?.force) {
        failures.push(`force push carried wrong repo/args: ${JSON.stringify(pushReqs[0])}`)
      }
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'p2-repo-b').catch(() => false), 'P2 followed to B after confirmed force push', 4000)

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      gitGate = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        for (const it of window.__p2Paused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__p2Paused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [snapKey(p2RepoA), snapKey(p2RepoB), viewKey(p2RepoA), viewKey(p2RepoB)]).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'P2 restored app', 5000).catch(() => {})
    }
  })

  await step('S1 setRepo cleanup: stale Branches refs from A dropped after switching to uncached B, and overlay opened during explicit switch closes', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const s1RepoA = path.join(root, 's1-repo-a')
    const s1RepoB = path.join(root, 's1-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    mkdirSync(s1RepoA, { recursive: true })
    mkdirSync(s1RepoB, { recursive: true })
    gIn(s1RepoA, 'init', '-q', '-b', 's1-branch-a')
    writeFileSync(path.join(s1RepoA, 'a.txt'), 'A1\n')
    gIn(s1RepoA, 'add', '.')
    gIn(s1RepoA, 'commit', '-qm', 'S1-A initial')

    gIn(s1RepoB, 'init', '-q', '-b', 's1-branch-b')
    writeFileSync(path.join(s1RepoB, 'b.txt'), 'B1\n')
    gIn(s1RepoB, 'add', '.')
    gIn(s1RepoB, 'commit', '-qm', 'S1-B initial')
    writeFileSync(path.join(s1RepoB, 'b.txt'), 'B1 dirty\n')

    let activeS1 = s1RepoA
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    let releaseRefsA = null
    let releaseStatusB = null
    let releaseResolve = null
    await page.evaluate(() => {
      window.__s1Paused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__s1Paused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeS1,
        workspaces: [
          { name: 's1-repo-a', branch: 's1-branch-a', path: s1RepoA, kind: 'worktree' },
          { name: 's1-repo-b', branch: 's1-branch-b', path: s1RepoB, kind: 'worktree' }
        ]
      })
      activeS1 = s1RepoA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's1-repo-a').catch(() => false), 'S1 A loaded')
      await until(() => page.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.status), snapKey(s1RepoA)), 'S1 A snap')
      await clickTab('Changes')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('Changes')), 'S1 A on Changes')

      // (a) Branches tab on A with refs held -> switch to uncached B -> release refs: no row of A in page
      let holdRefsA = true
      let onRefsAEntered
      const refsAEntered = new Promise((r) => (onRefsAEntered = r))
      const refsAGate = new Promise((r) => (releaseRefsA = r))
      let holdStatusB = false
      let onStatusBEntered
      const statusBEntered = new Promise((r) => (onStatusBEntered = r))
      const statusBGate = new Promise((r) => (releaseStatusB = r))
      gitGate = async (input) => {
        if (holdRefsA && input?.op === 'refs' && input?.repo === s1RepoA) {
          holdRefsA = false
          onRefsAEntered()
          await refsAGate
        } else if (holdStatusB && input?.op === 'status' && input?.repo === s1RepoB) {
          holdStatusB = false
          onStatusBEntered()
          await statusBGate
        }
      }
      await clickTab('Branches')
      await withDeadline(refsAEntered, 'S1 refs on A entered', 4000)

      await page.evaluate((k) => localStorage.removeItem(k), snapKey(s1RepoB))
      holdStatusB = true
      activeS1 = s1RepoB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(statusBEntered, 'S1 status on B entered', 4000)
      await until(() => page.$('#main .repo-loading').then(Boolean), 'S1 B loading skeleton visible', 3000)

      releaseRefsA()
      releaseRefsA = null
      await twoFrames()
      await syncBridge('S1 after A refs released')

      const mainState = await page.evaluate(() => ({
        hasA: document.querySelector('#main')?.textContent.includes('s1-branch-a') || false,
        hasSkel: Boolean(document.querySelector('#main .repo-loading'))
      }))
      if (mainState.hasA) failures.push('(a) stale Branches rows of A rendered into uncached B')
      if (!mainState.hasSkel) failures.push('(a) stale Branches view of A replaced B loading skeleton')

      releaseStatusB()
      releaseStatusB = null
      gitGate = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's1-repo-b').catch(() => false), 'S1 B loaded', 4000)
      await until(() => page.$('#main .repo-loading').then((x) => !x), 'S1 B skeleton cleared', 4000)

      // (b) Explicit switch ("Follow focused workspace") awaits repo.resolve; overlay opened meanwhile must close on switch
      await clickTab('Changes')
      await until(() => page.$('#main [title="Discard all changes"]').then(Boolean), 'S1 B Discard all button visible', 3000)
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'S1 repo menu to pin B', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('s1-branch-b'))?.click())
      await until(() => page.$('.menu').then((x) => !x), 'S1 pin menu closed', 2000)
      await until(() => page.$('#main [title="Discard all changes"]').then(Boolean), 'S1 B still on Changes after pin', 3000)

      let holdResolve = true
      let onResolveEntered
      const resolveEntered = new Promise((r) => (onResolveEntered = r))
      const resolveGate = new Promise((r) => (releaseResolve = r))
      activeS1 = s1RepoA
      handlers['repo.resolve'] = async () => {
        if (holdResolve) {
          holdResolve = false
          onResolveEntered()
          await resolveGate
        }
        return {
          focused: activeS1,
          workspaces: [
            { name: 's1-repo-a', branch: 's1-branch-a', path: s1RepoA, kind: 'worktree' },
            { name: 's1-repo-b', branch: 's1-branch-b', path: s1RepoB, kind: 'worktree' }
          ]
        }
      }
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'S1 repo menu for Follow focused', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Follow focused workspace'))?.click())
      await withDeadline(resolveEntered, 'S1 Follow focused resolve entered', 3000)

      await page.evaluate(() => document.querySelector('#main [title="Discard all changes"]')?.click())
      await until(() => page.$('.overlay .dialog').then(Boolean), 'S1 discard confirm opened during lookup', 2000)

      releaseResolve()
      releaseResolve = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's1-repo-a').catch(() => false), 'S1 switched to A', 4000)
      await twoFrames()
      await syncBridge('S1b after switch to A')

      const overlayStillOpen = await page.evaluate(() => Boolean(document.querySelector('.overlay, .menu')))
      if (overlayStillOpen) failures.push('(b) overlay opened during explicit switch lookup remained open over new repo')

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseRefsA?.()
      releaseStatusB?.()
      releaseResolve?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        localStorage.removeItem('gitx.pinnedRepo')
        for (const it of window.__s1Paused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__s1Paused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [snapKey(s1RepoA), snapKey(s1RepoB), viewKey(s1RepoA), viewKey(s1RepoB)]).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'S1 restored app', 5000).catch(() => {})
    }
  })

  await step('S2 drop switch-and-merge: Open that worktree on branch-in-use switches to worktree without opening merge dialog', async () => {
    const s2Main = path.join(root, 's2-repo-main')
    const s2Wt = path.join(root, 's2-wt')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    mkdirSync(s2Main, { recursive: true })
    gIn(s2Main, 'init', '-q', '-b', 'main')
    writeFileSync(path.join(s2Main, 'f.txt'), 'base\n')
    gIn(s2Main, 'add', '.')
    gIn(s2Main, 'commit', '-qm', 'S2 base')
    gIn(s2Main, 'checkout', '-qb', 'src-s2')
    writeFileSync(path.join(s2Main, 'src.txt'), 'src\n')
    gIn(s2Main, 'add', '.')
    gIn(s2Main, 'commit', '-qm', 'S2 src')
    gIn(s2Main, 'checkout', '-q', 'main')
    gIn(s2Main, 'worktree', 'add', '-q', '-b', 'dst-s2', s2Wt, 'main')

    let activeS2 = s2Wt
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const savedWtOpen = handlers['worktree.open']
    await page.evaluate(() => {
      window.__s2Paused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__s2Paused5s.push(it)
        }
      }
    })
    try {
      handlers['worktree.open'] = async () => ({ opened: false })
      handlers['repo.resolve'] = async () => ({
        focused: activeS2,
        workspaces: [
          { name: 's2-repo-main', branch: 'main', path: s2Main },
          { name: 's2-wt', branch: 'dst-s2', path: s2Wt }
        ]
      })
      // Seed snapshot for s2Wt so pinRepo(s2Wt) fills state.status immediately with branch dst-s2
      activeS2 = s2Wt
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's2-wt').catch(() => false), 'S2 wt seeded')
      await until(() => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null')?.status?.branch === 'dst-s2', snapKey(s2Wt)), 'S2 wt snap saved')

      // Load main worktree and go to Branches
      activeS2 = s2Main
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's2-repo-main').catch(() => false), 'S2 main loaded')
      await clickTab('Branches')
      await until(() => page.evaluate(() => Boolean(document.querySelector('[data-drag-ref="src-s2"]') && document.querySelector('[data-drop-ref="dst-s2"]'))), 'S2 branch rows visible', 3000)

      // Drag src-s2 onto dst-s2 -> "Switch to dst-s2, then merge src-s2 in"
      await page.evaluate(() => {
        const src = document.querySelector('[data-drag-ref="src-s2"]')
        const dst = document.querySelector('[data-drop-ref="dst-s2"]')
        const ds = new Event('dragstart', { bubbles: true, cancelable: true })
        Object.defineProperty(ds, 'dataTransfer', { value: { effectAllowed: '', setData() {} } })
        src.dispatchEvent(ds)
        dst.dispatchEvent(new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }))
      })
      await until(() => page.evaluate(() => [...document.querySelectorAll('.menu button')].some((b) => b.textContent.includes('Switch to dst-s2'))), 'S2 drop menu opened', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Switch to dst-s2'))?.click())

      // Branch is checked out in s2Wt -> click "Open that worktree"
      await until(() => page.$eval('.overlay .dialog', (d) => d.textContent.includes('another worktree')).catch(() => false), 'S2 another worktree dialog opened', 3000)
      let onWtOpen
      let onWtStatus
      const wtOpenDone = new Promise((r) => (onWtOpen = r))
      const wtStatusDone = new Promise((r) => (onWtStatus = r))
      handlers['worktree.open'] = async () => {
        onWtOpen?.()
        return { opened: false }
      }
      gitGate = async (input) => {
        if (input?.op === 'status' && input?.repo === s2Wt) onWtStatus?.()
      }
      await page.evaluate(() => [...document.querySelectorAll('.overlay .btn')].find((b) => b.textContent.includes('Open that worktree'))?.click())
      await Promise.race([
        Promise.all([wtOpenDone, wtStatusDone]),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: S2 worktree.open + s2Wt status')), 3000))
      ])
      gitGate = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's2-wt').catch(() => false), 'S2 switched to worktree', 3000)
      await syncBridge('S2 after Open that worktree')
      await twoFrames()

      const mergeDialogText = await page.evaluate(() => document.querySelector('.overlay .dialog')?.textContent || '')
      if (mergeDialogText) {
        throw new Error('unexpected dialog opened on other worktree: ' + mergeDialogText.slice(0, 80))
      }
    } finally {
      gitGate = null
      if (savedWtOpen) handlers['worktree.open'] = savedWtOpen
      else delete handlers['worktree.open']
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        localStorage.removeItem('gitx.pinnedRepo')
        for (const it of window.__s2Paused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__s2Paused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [snapKey(s2Main), snapKey(s2Wt), viewKey(s2Main), viewKey(s2Wt)]).catch(() => {})
      await page.evaluate(() => document.querySelector('#repoBtn')?.click()).catch(() => {})
      await until(() => page.$('.menu').then(Boolean), 'S2 cleanup menu', 1500).catch(() => {})
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Follow focused workspace'))?.click()).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'S2 restored app', 5000).catch(() => {})
    }
  })

  await step('S3 switch leftovers: pinRepo on current repo keeps state, picking uncached repo from no-repo shows skeleton, held F5 updates workspaces and folder bar without switching', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const s3Origin = path.join(root, 's3-origin.git')
    const s3Folder = path.join(root, 's3-folder')
    const s3Child1 = path.join(s3Folder, 's3-child-1')
    const s3Child2 = path.join(s3Folder, 's3-child-2')
    const s3Uncached = path.join(root, 's3-uncached')
    const s3Other = path.join(root, 's3-other')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', s3Origin])
    for (const d of [s3Child1, s3Child2, s3Uncached, s3Other]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', 'main')
      writeFileSync(path.join(d, 'f.txt'), path.basename(d) + '\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + path.basename(d))
    }
    gIn(s3Child1, 'remote', 'add', 'origin', s3Origin)
    gIn(s3Child1, 'push', '-qu', 'origin', 'main')

    let activeS3 = s3Child1
    let wsS3 = [{ name: 's3-child-1', branch: 's3-c1-br', path: s3Child1, kind: 'worktree' }]
    let resolveCount = 0
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    let releaseGate = null
    await page.evaluate(() => {
      window.__s3Paused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__s3Paused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => {
        resolveCount++
        return { focused: activeS3, workspaces: wsS3 }
      }
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's3-child-1').catch(() => false), 'S3 child1 loaded')
      await until(() => page.$('#toolbar [data-op="fetch"]:not([disabled])').then(Boolean), 'S3 child1 toolbar enabled')

      // (a) pinRepo(p) on the repo already shown without snapshot keeps status/toolbar instead of resetting under old list
      await page.evaluate((k) => localStorage.removeItem(k), snapKey(s3Child1))
      let holdStatusA = true
      let onStatusAEntered
      const statusAEntered = new Promise((r) => (onStatusAEntered = r))
      const statusAGate = new Promise((r) => (releaseGate = r))
      gitGate = async (input) => {
        if (holdStatusA && input?.op === 'status' && input?.repo === s3Child1) {
          holdStatusA = false
          onStatusAEntered()
          await statusAGate
        }
      }
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'S3a repo menu opened', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('s3-c1-br'))?.click())
      await withDeadline(statusAEntered, 'S3a status entered', 3000)
      await twoFrames()
      await syncBridge('S3a while status held')
      const fetchDisabled = await page.evaluate(() => Boolean(document.querySelector('#toolbar [data-op="fetch"]')?.disabled))
      if (fetchDisabled) failures.push('(a) pinRepo on already-shown repo wiped state.status and disabled toolbar before worker answered')
      releaseGate()
      releaseGate = null
      gitGate = null
      await until(() => page.$('#toolbar [data-op="fetch"]:not([disabled])').then(Boolean), 'S3a settled', 3000)
      // Unpin before (b)
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'S3a unpin menu', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Follow focused workspace'))?.click())
      await until(() => page.$('.menu').then((x) => !x), 'S3a unpin closed', 2000)

      // (b) Picking an uncached repo from "No repository" state shows loading skeleton immediately (header does not stay "No repository")
      activeS3 = null
      wsS3 = []
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'No repository').catch(() => false), 'S3b No repository state', 3000)
      await page.evaluate((k) => localStorage.removeItem(k), snapKey(s3Uncached))
      let holdStatusU = true
      let onStatusUEntered
      const statusUEntered = new Promise((r) => (onStatusUEntered = r))
      const statusUGate = new Promise((r) => (releaseGate = r))
      gitGate = async (input) => {
        if (holdStatusU && input?.op === 'status' && input?.repo === s3Uncached) {
          holdStatusU = false
          onStatusUEntered()
          await statusUGate
        }
      }
      activeS3 = s3Uncached
      wsS3 = [{ name: 's3-uncached', branch: 'main', path: s3Uncached, kind: 'worktree' }]
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(statusUEntered, 'S3b uncached status entered', 3000)
      await twoFrames()
      await syncBridge('S3b while uncached status held')
      const s3b = await page.evaluate(() => ({
        header: document.querySelector('#repoName')?.textContent || '',
        hasSkel: Boolean(document.querySelector('#main .repo-loading'))
      }))
      if (!s3b.hasSkel || s3b.header === 'No repository') {
        failures.push(`(b) uncached repo from no-repo did not show skeleton: ${JSON.stringify(s3b)}`)
      }
      releaseGate()
      releaseGate = null
      gitGate = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's3-uncached').catch(() => false), 'S3b uncached loaded', 4000)

      // (c) Held F5 still reads repo.resolve, updates workspaces & folder bar, and refuses only the switch
      activeS3 = s3Child1
      wsS3 = [{ name: 's3-child-1', branch: 's3-c1-br', path: s3Child1, kind: 'worktree' }]
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's3-child-1').catch(() => false), 'S3c child1 loaded', 3000)
      await page.evaluate(() => document.querySelector('#toolbar [data-op="push"]')?.click())
      await until(() => page.$('.menu').then(Boolean), 'S3c push menu', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Force push'))?.click())
      await until(() => page.$eval('.overlay .dialog', (d) => d.textContent.includes('Force push?')).catch(() => false), 'S3c confirm open', 2000)

      const countBefore1 = resolveCount
      activeS3 = s3Folder
      wsS3 = [
        { name: 's3-child-1', branch: 's3-c1-br', path: s3Child1, kind: 'worktree' },
        { name: 's3-extra-ws', branch: 'main', path: s3Other, kind: 'worktree' }
      ]
      let onF5Status1
      const f5Status1 = new Promise((r) => (onF5Status1 = r))
      gitGate = async (input) => {
        if (input?.op === 'status') onF5Status1?.()
      }
      await page.keyboard.press('F5')
      await withDeadline(f5Status1, 'S3c F5 #1 status', 3000)
      gitGate = null
      await twoFrames()
      await syncBridge('S3c after F5 #1')
      const folderBarText = await page.evaluate(() => document.querySelector('#folderBar')?.textContent || '')
      if (resolveCount <= countBefore1) failures.push('(c) held F5 returned before calling repo.resolve')
      if (!folderBarText.includes('s3-child-2')) failures.push(`(c) held F5 did not update folder bar: "${folderBarText}"`)

      // Now point focus to unrelated s3Other and press F5: must call repo.resolve, stay on child1, and update workspace list
      const countBefore2 = resolveCount
      activeS3 = s3Other
      wsS3 = [
        { name: 's3-child-1', branch: 's3-c1-br', path: s3Child1, kind: 'worktree' },
        { name: 's3-extra-ws-2', branch: 'main', path: s3Other, kind: 'worktree' }
      ]
      let onF5Status2
      const f5Status2 = new Promise((r) => (onF5Status2 = r))
      gitGate = async (input) => {
        if (input?.op === 'status') onF5Status2?.()
      }
      await page.keyboard.press('F5')
      await withDeadline(f5Status2, 'S3c F5 #2 status', 3000)
      gitGate = null
      await twoFrames()
      await syncBridge('S3c after F5 #2')
      const headerWhileHeld = await page.$eval('#repoName', (e) => e.textContent)
      if (resolveCount <= countBefore2) failures.push('(c) second held F5 did not call repo.resolve')
      if (!headerWhileHeld.includes('s3-child-1')) failures.push(`(c) held F5 switched header away from child1 to "${headerWhileHeld}"`)

      // Cancel confirm -> panel follows to s3Other and repo menu shows updated workspace list
      await page.evaluate(() => [...document.querySelectorAll('.overlay .btn')].find((b) => b.textContent.trim() === 'Cancel')?.click())
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's3-other').catch(() => false), 'S3c followed to s3-other after cancel', 3000)

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseGate?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        localStorage.removeItem('gitx.pinnedRepo')
        for (const it of window.__s3Paused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__s3Paused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [s3Child1, s3Child2, s3Uncached, s3Other].flatMap((p) => [snapKey(p), viewKey(p)])).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'S3 restored app', 5000).catch(() => {})
    }
  })

  await step('S4a amend draft: state.amend follows box at once, empty draft drops amend on leave, and late lastMessage updates live textarea only when still amending', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const s4aA = path.join(root, 's4a-repo-a')
    const s4aB = path.join(root, 's4a-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    mkdirSync(s4aA, { recursive: true })
    mkdirSync(s4aB, { recursive: true })
    gIn(s4aA, 'init', '-q', '-b', 'feat-s4a')
    writeFileSync(path.join(s4aA, 'a.txt'), 'A1\n')
    gIn(s4aA, 'add', '.')
    gIn(s4aA, 'commit', '-qm', 'S4a initial commit')

    gIn(s4aB, 'init', '-q', '-b', 'main')
    writeFileSync(path.join(s4aB, 'b.txt'), 'B1\n')
    gIn(s4aB, 'add', '.')
    gIn(s4aB, 'commit', '-qm', 'S4b initial commit')

    let activeS4a = s4aB
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    let releaseLm = null
    await page.evaluate(() => {
      window.__s4aPaused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__s4aPaused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeS4a,
        workspaces: [
          { name: 's4a-repo-a', branch: 'feat-s4a', path: s4aA },
          { name: 's4a-repo-b', branch: 'main', path: s4aB }
        ]
      })
      activeS4a = s4aB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's4a-repo-b').catch(() => false), 'S4a B seeded')
      await until(() => page.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.status), snapKey(s4aB)), 'S4a B snap')

      activeS4a = s4aA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's4a-repo-a').catch(() => false), 'S4a A seeded')
      await until(() => page.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.status), snapKey(s4aA)), 'S4a A snap')
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box input[type="checkbox"]').then(Boolean), 'S4a A commit box')

      // (1) Amend checkbox: hold lastMessage on A, tick Amend, switch to B, release lastMessage, return to A
      let holdLm = true
      let onLmEntered
      const lmEntered1 = new Promise((r) => (onLmEntered = r))
      const lmGate1 = new Promise((r) => (releaseLm = r))
      gitGate = async (input) => {
        if (holdLm && input?.op === 'lastMessage' && input?.repo === s4aA) {
          holdLm = false
          onLmEntered()
          await lmGate1
        }
      }
      await page.evaluate(() => document.querySelector('#main .commit-box input[type="checkbox"]')?.click())
      await withDeadline(lmEntered1, 'S4a checkbox lastMessage entered', 3000)

      activeS4a = s4aB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's4a-repo-b').catch(() => false), 'S4a switched to B during checkbox lastMessage', 3000)
      releaseLm()
      releaseLm = null
      gitGate = null
      await twoFrames()
      await syncBridge('S4a after checkbox lastMessage released')

      activeS4a = s4aA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's4a-repo-a').catch(() => false), 'S4a returned to A after checkbox', 3000)
      await until(() => page.$('#main .commit-box input[type="checkbox"]').then(Boolean), 'S4a A commit box back')
      const box1 = await page.evaluate(() => ({
        checked: Boolean(document.querySelector('#main .commit-box input[type="checkbox"]')?.checked),
        text: document.querySelector('#main .commit-box textarea')?.value || ''
      }))
      if (box1.checked && !box1.text) failures.push('(checkbox) amend flag stored over empty draft on A')

      if (box1.checked) {
        await page.evaluate(() => document.querySelector('#main .commit-box input[type="checkbox"]')?.click())
        await twoFrames()
      }

      // (2) Toast Amend action: commit on A -> toast "Amend" -> hold lastMessage -> switch to B -> release -> return to A
      writeFileSync(path.join(s4aA, 'a.txt'), 'A2\n')
      gIn(s4aA, 'add', 'a.txt')
      await page.keyboard.press('F5')
      await until(() => page.evaluate(() => document.querySelector('#main')?.textContent.includes('a.txt')), 'S4a staged a.txt shown', 3000)
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        ta.value = 'S4a second commit'
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await page.evaluate(() => document.querySelector('#main .commit-box .btn.primary')?.click())
      await until(() => page.evaluate(() => [...document.querySelectorAll('.toast button')].some((b) => b.textContent.trim() === 'Amend')), 'S4a Committed toast Amend button', 4000)

      let holdLm2 = true
      let onLm2Entered
      const lmEntered2 = new Promise((r) => (onLm2Entered = r))
      const lmGate2 = new Promise((r) => (releaseLm = r))
      gitGate = async (input) => {
        if (holdLm2 && input?.op === 'lastMessage' && input?.repo === s4aA) {
          holdLm2 = false
          onLm2Entered()
          await lmGate2
        }
      }
      await page.evaluate(() => [...document.querySelectorAll('.toast button')].find((b) => b.textContent.trim() === 'Amend')?.click())
      await withDeadline(lmEntered2, 'S4a toast lastMessage entered', 3000)

      activeS4a = s4aB
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's4a-repo-b').catch(() => false), 'S4a switched to B during toast lastMessage', 3000)
      releaseLm()
      releaseLm = null
      gitGate = null
      await twoFrames()
      await syncBridge('S4a after toast lastMessage released')

      activeS4a = s4aA
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 's4a-repo-a').catch(() => false), 'S4a returned to A after toast', 3000)
      await until(() => page.$('#main .commit-box input[type="checkbox"]').then(Boolean), 'S4a A commit box back after toast')
      const box2 = await page.evaluate(() => ({
        checked: Boolean(document.querySelector('#main .commit-box input[type="checkbox"]')?.checked),
        text: document.querySelector('#main .commit-box textarea')?.value || ''
      }))
      if (box2.checked && !box2.text) failures.push('(toast) amend flag stored over empty draft on A')

      if (box2.checked) {
        await page.evaluate(() => document.querySelector('#main .commit-box input[type="checkbox"]')?.click())
        await twoFrames()
      }

      // (3) Tick Amend with lastMessage held, type a message, commit: request must carry amend: true
      writeFileSync(path.join(s4aA, 'a.txt'), 'A3\n')
      gIn(s4aA, 'add', 'a.txt')
      await page.keyboard.press('F5')
      await until(() => page.evaluate(() => document.querySelector('#main')?.textContent.includes('a.txt')), 'S4a staged A3 shown', 3000)

      let holdLm3 = true
      let onLm3Entered
      const lmEntered3 = new Promise((r) => (onLm3Entered = r))
      const lmGate3 = new Promise((r) => (releaseLm = r))
      const commitReqs3 = []
      gitGate = async (input) => {
        if (holdLm3 && input?.op === 'lastMessage' && input?.repo === s4aA) {
          holdLm3 = false
          onLm3Entered()
          await lmGate3
        } else if (input?.op === 'commit' && input?.repo === s4aA) {
          commitReqs3.push({ message: input.args?.message, amend: input.args?.amend })
        }
      }
      await page.evaluate(() => document.querySelector('#main .commit-box input[type="checkbox"]')?.click())
      await withDeadline(lmEntered3, 'S4a held lastMessage before typing', 3000)
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        ta.value = 'S4a typed while held'
        ta.dispatchEvent(new Event('input', { bubbles: true }))
        document.querySelector('#main .commit-box .btn.primary')?.click()
      })
      await until(() => commitReqs3.length > 0, 'S4a commit request sent while lastMessage held', 4000)
      releaseLm()
      releaseLm = null
      gitGate = null
      await syncBridge('S4a after held-lastMessage commit')
      if (commitReqs3[0].amend !== true || commitReqs3[0].message !== 'S4a typed while held') {
        failures.push('(held-commit) commit request did not carry amend: true: ' + JSON.stringify(commitReqs3[0]))
      }

      // Reset cleanly (F5 exposes any leaked state.amend/commitDraft from the buggy case above)
      await page.keyboard.press('F5')
      await syncBridge('S4a reset before redraw checks')
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        if (ta) (ta.value = ''), ta.dispatchEvent(new Event('input', { bubbles: true }))
        const cb = document.querySelector('#main .commit-box input[type="checkbox"]')
        if (cb?.checked) cb.click()
      })
      await twoFrames()

      // (4a) Redraw while lastMessage is held, untick the redrawn box: state.amend stays false and draft stays empty
      let holdLm4 = true
      let onLm4Entered
      const lmEntered4 = new Promise((r) => (onLm4Entered = r))
      const lmGate4 = new Promise((r) => (releaseLm = r))
      gitGate = async (input) => {
        if (holdLm4 && input?.op === 'lastMessage' && input?.repo === s4aA) {
          holdLm4 = false
          onLm4Entered()
          await lmGate4
        }
      }
      await page.evaluate(() => document.querySelector('#main .commit-box input[type="checkbox"]')?.click())
      await withDeadline(lmEntered4, 'S4a redraw-untick lastMessage entered', 3000)
      await clickTab('History')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('History')), 'S4a left to History (4a)')
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box input[type="checkbox"]').then(Boolean), 'S4a redrawn Changes (4a)')
      await page.evaluate(() => {
        const cb = document.querySelector('#main .commit-box input[type="checkbox"]')
        if (cb?.checked) cb.click()
      })
      releaseLm()
      releaseLm = null
      gitGate = null
      await twoFrames()
      await syncBridge('S4a after redraw-untick lastMessage released')
      await clickTab('History')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('History')), 'S4a left to History (4a verify)')
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box input[type="checkbox"]').then(Boolean), 'S4a redrawn Changes (4a verify)')
      const box4a = await page.evaluate(() => ({
        checked: Boolean(document.querySelector('#main .commit-box input[type="checkbox"]')?.checked),
        text: document.querySelector('#main .commit-box textarea')?.value || ''
      }))
      if (box4a.checked || box4a.text) {
        failures.push('(redraw-untick) stale lastMessage re-ticked amend or filled draft: ' + JSON.stringify(box4a))
      }
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        if (ta) (ta.value = ''), ta.dispatchEvent(new Event('input', { bubbles: true }))
        const cb = document.querySelector('#main .commit-box input[type="checkbox"]')
        if (cb?.checked) cb.click()
      })
      await twoFrames()

      // (4b) Redraw while lastMessage is held, staying ticked: fills the live textarea in the page, not the detached one
      let holdLm5 = true
      let onLm5Entered
      const lmEntered5 = new Promise((r) => (onLm5Entered = r))
      const lmGate5 = new Promise((r) => (releaseLm = r))
      gitGate = async (input) => {
        if (holdLm5 && input?.op === 'lastMessage' && input?.repo === s4aA) {
          holdLm5 = false
          onLm5Entered()
          await lmGate5
        }
      }
      await page.evaluate(() => document.querySelector('#main .commit-box input[type="checkbox"]')?.click())
      await withDeadline(lmEntered5, 'S4a redraw-live-ta lastMessage entered', 3000)
      await clickTab('History')
      await until(() => page.$eval('.tab.active', (t) => t.textContent.includes('History')), 'S4a left to History (4b)')
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'S4a redrawn Changes (4b)')
      releaseLm()
      releaseLm = null
      gitGate = null
      await twoFrames()
      await syncBridge('S4a after redraw-live-ta lastMessage released')
      const box4b = await page.evaluate(() => ({
        checked: Boolean(document.querySelector('#main .commit-box input[type="checkbox"]')?.checked),
        text: document.querySelector('#main .commit-box textarea')?.value || '',
        btnDisabled: Boolean(document.querySelector('#main .commit-box .btn.primary')?.disabled)
      }))
      if (!box4b.checked || box4b.text !== 'S4a typed while held' || box4b.btnDisabled) {
        failures.push('(redraw-live-ta) lastMessage did not fill live textarea and enable button: ' + JSON.stringify(box4b))
      }

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseLm?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        for (const it of window.__s4aPaused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__s4aPaused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [snapKey(s4aA), snapKey(s4aB), viewKey(s4aA), viewKey(s4aB)]).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'S4a restored app', 5000).catch(() => {})
    }
  })

  await step('S4b remote draft keys: ssh:// paths differing only in letter case keep separate commit drafts', async () => {
    const s4bUpperDir = path.join(root, 's4b-upper')
    const s4bLowerDir = path.join(root, 's4b-lower')
    const remoteUpper = 'ssh://srv/work/App'
    const remoteLower = 'ssh://srv/work/app'
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    for (const d of [s4bUpperDir, s4bLowerDir]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', 'main')
      writeFileSync(path.join(d, 'f.txt'), path.basename(d) + '\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + path.basename(d))
    }

    let activeS4b = remoteUpper
    const savedGit = handlers['git']
    const savedInside = handlers['repo.inside']
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    await page.evaluate(() => {
      window.__s4bPaused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__s4bPaused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeS4b,
        workspaces: [
          { name: 'App', branch: 'main', path: remoteUpper, host: 'srv', kind: 'worktree' },
          { name: 'app', branch: 'main', path: remoteLower, host: 'srv', kind: 'worktree' }
        ]
      })
      handlers['repo.inside'] = async (input) => {
        if (input?.path === remoteUpper || input?.path === remoteLower) return { path: input.path, isRepo: true, children: [] }
        return savedInside(input)
      }
      handlers['git'] = async (input) => {
        if (input?.repo === remoteUpper || input?.repo === remoteLower) {
          const realDir = input.repo === remoteUpper ? s4bUpperDir : s4bLowerDir
          const out = await savedGit({ ...input, repo: realDir })
          if (input.op === 'status' && out) return { ...out, toplevel: input.repo }
          return out
        }
        return savedGit(input)
      }

      // Type draft in ssh://srv/work/App
      activeS4b = remoteUpper
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoBtn', (e, want) => e.title === want, remoteUpper).catch(() => false), 'S4b Upper loaded', 4000)
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'S4b Upper textarea')
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        ta.value = 'draft for Upper App'
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })

      // Switch to ssh://srv/work/app -> must NOT see Upper App's draft
      activeS4b = remoteLower
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoBtn', (e, want) => e.title === want, remoteLower).catch(() => false), 'S4b Lower loaded', 4000)
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'S4b Lower textarea')
      const lowerInitial = await page.$eval('#main .commit-box textarea', (ta) => ta.value)
      if (lowerInitial !== '') failures.push(`ssh://srv/work/app saw draft "${lowerInitial}" from ssh://srv/work/App`)

      // Type distinct draft in ssh://srv/work/app
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        ta.value = 'draft for lower app'
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })

      // Switch back to ssh://srv/work/App -> must restore Upper App's draft
      activeS4b = remoteUpper
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoBtn', (e, want) => e.title === want, remoteUpper).catch(() => false), 'S4b Upper back', 4000)
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'S4b Upper textarea back')
      const upperBack = await page.$eval('#main .commit-box textarea', (ta) => ta.value)
      if (upperBack !== 'draft for Upper App') failures.push(`ssh://srv/work/App draft corrupted to "${upperBack}"`)

      // Switch back to ssh://srv/work/app -> must restore lower app's draft
      activeS4b = remoteLower
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoBtn', (e, want) => e.title === want, remoteLower).catch(() => false), 'S4b Lower back', 4000)
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'S4b Lower textarea back')
      const lowerBack = await page.$eval('#main .commit-box textarea', (ta) => ta.value)
      if (lowerBack !== 'draft for lower app') failures.push(`ssh://srv/work/app draft corrupted to "${lowerBack}"`)

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      handlers['git'] = savedGit
      handlers['repo.inside'] = savedInside
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        for (const it of window.__s4bPaused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__s4bPaused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [snapKey(remoteUpper), snapKey(remoteLower), viewKey(remoteUpper), viewKey(remoteLower)]).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'S4b restored app', 5000).catch(() => {})
    }
  })

  await step('O1 history restore on switch: shows loading skeleton until worker answers, then restores scroll and docked commit at row 200 and row 5', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const o1RepoA = path.join(root, 'o1-repo-a')
    const o1RepoB = path.join(root, 'o1-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    mkdirSync(o1RepoA, { recursive: true })
    mkdirSync(o1RepoB, { recursive: true })
    gIn(o1RepoA, 'init', '-q', '-b', 'main')
    let stream = ''
    for (let i = 1; i <= 220; i++) {
      const msg = `O1 Commit ${i}\n`
      const body = `v${i}\n`
      stream += `commit refs/heads/main\nmark :${i}\ncommitter Test <t@e2e.test> ${1700000000 + i} +0000\ndata ${msg.length}\n${msg}`
      if (i > 1) stream += `from :${i - 1}\n`
      stream += `M 100644 inline file.txt\ndata ${body.length}\n${body}\n`
    }
    execFileSync('git', ['fast-import', '--quiet'], { cwd: o1RepoA, input: stream })
    gIn(o1RepoA, 'reset', '--hard', '-q', 'HEAD')
    const hashes = gIn(o1RepoA, 'rev-list', 'HEAD').split('\n') // hashes[0] = Commit 220, hashes[199] = Commit 21
    const hash200 = hashes[199]
    const hash5 = hashes[5]

    gIn(o1RepoB, 'init', '-q', '-b', 'main')
    writeFileSync(path.join(o1RepoB, 'b.txt'), 'B\n')
    gIn(o1RepoB, 'add', '.')
    gIn(o1RepoB, 'commit', '-qm', 'O1 B init')

    let activeO1 = o1RepoA
    let releaseStatusA = null
    let releaseLogA = null
    let tabPage = null
    const graphHtml = readFileSync(path.join(PLUGIN, 'panel/graph.html'), 'utf8')
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeO1,
        workspaces: [
          { name: 'o1-repo-a', branch: 'main', path: o1RepoA, kind: 'worktree' },
          { name: 'o1-repo-b', branch: 'main', path: o1RepoB, kind: 'worktree' }
        ]
      })
      tabPage = await browser.newPage()
      await tabPage.setViewport({ width: 1280, height: 820 })
      tabPage.on('pageerror', (e) => errors.push('O1 tabPage: ' + String(e)))
      await tabPage.exposeFunction('__orcaRequest', dispatchRequest)
      await tabPage.evaluateOnNewDocument(() => {
        document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'))
        const nativeSI = window.setInterval.bind(window)
        const hostListeners = new Map()
        window.setInterval = (fn, ms, ...a) => (ms === 5000 ? 0 : nativeSI(fn, ms, ...a))
        window.__emitOrca = (name, data) => {
          for (const fn of hostListeners.get(name) || []) fn(data)
        }
        window.orca = Object.freeze({
          api: { major: 1, minor: 3 },
          locale: 'en',
          plugin: {
            request: async (name, input) => {
              const r = await window.__orcaRequest(name, input ?? null)
              if (r.error) throw new Error(r.error)
              return r.out
            },
            on: () => ({ dispose() {} })
          },
          document: { get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: '{}' } }), onDidChange() {} },
          host: { has: () => false, call: async () => ({}) },
          on: (name, fn) => {
            if (!hostListeners.has(name)) hostListeners.set(name, new Set())
            hostListeners.get(name).add(fn)
            return { dispose: () => hostListeners.get(name)?.delete(fn) }
          }
        })
      })
      await tabPage.setRequestInterception(true)
      tabPage.on('request', (req) => (new URL(req.url()).hostname === 'gitx.test' ? req.respond({ status: 200, contentType: 'text/html', body: graphHtml }) : req.respond({ status: 404, body: '' })))
      await tabPage.goto('http://gitx.test/graph.html', { waitUntil: 'domcontentloaded' })
      await until(() => tabPage.$eval('#repoName', (e) => e.textContent === 'o1-repo-a').catch(() => false), 'O1 A loaded', 5000)
      await until(() => tabPage.evaluate(() => document.querySelectorAll('#main .commit-row').length >= 220), 'O1 all 220 commits drawn', 5000)
      await until(() => tabPage.evaluate((k) => (JSON.parse(localStorage.getItem(k) || 'null')?.commits?.length || 0) === 150, snapKey(o1RepoA)), 'O1 150-commit snapshot saved', 4000)

      // Scroll to row 200 (Commit 21) and open it in the dock
      const targetScroll = await tabPage.evaluate((h) => {
        const main = document.querySelector('#main')
        const row = document.querySelector(`.commit-row[data-hash="${h}"]`)
        row.scrollIntoView({ block: 'center' })
        row.click()
        return Math.round(main.scrollTop)
      }, hash200)
      await until(() => tabPage.$eval('.sheet.dock', (s) => s.textContent.includes('O1 Commit 21')).catch(() => false), 'O1 Commit 21 docked', 3000)
      await until(
        () =>
          tabPage.evaluate((k, h, s) => {
            const v = JSON.parse(localStorage.getItem(k) || '{}')
            return v.open === h && Math.abs((v.scroll || 0) - s) < 10
          }, viewKey(o1RepoA), hash200, targetScroll),
        'O1 viewMem saved row 200 scroll and open',
        4000
      )

      // Switch to B, then back to A with status and log held: skeleton first (no snapshot), then restore after fresh log lands
      activeO1 = o1RepoB
      await tabPage.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => tabPage.$eval('#repoName', (e) => e.textContent === 'o1-repo-b').catch(() => false), 'O1 switched to B', 4000)

      let holdStatusA = true
      let onStatusAEntered
      const statusAEntered = new Promise((r) => (onStatusAEntered = r))
      const statusAGate = new Promise((r) => (releaseStatusA = r))
      let holdLogA = true
      let onLogAEntered
      const logAEntered = new Promise((r) => (onLogAEntered = r))
      const logAGate = new Promise((r) => (releaseLogA = r))
      gitGate = async (input) => {
        if (holdStatusA && input?.op === 'status' && input?.repo === o1RepoA) {
          holdStatusA = false
          onStatusAEntered()
          await statusAGate
        } else if (holdLogA && input?.op === 'log' && input?.repo === o1RepoA) {
          holdLogA = false
          onLogAEntered()
          await logAGate
        }
      }
      activeO1 = o1RepoA
      await tabPage.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(statusAEntered, 'O1 A status entered', 4000)
      await tabPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      const heldBeyond = await tabPage.evaluate(() => ({
        hasSkel: Boolean(document.querySelector('#main .repo-loading')),
        rows: document.querySelectorAll('#main .commit-row').length,
        repoName: document.querySelector('#repoName')?.textContent || ''
      }))
      if (!heldBeyond.hasSkel || heldBeyond.rows > 0 || heldBeyond.repoName === 'o1-repo-a' || heldBeyond.repoName === 'o1-repo-b') {
        failures.push(`(beyond) switch did not show clean skeleton while status held: ${JSON.stringify(heldBeyond)}`)
      }
      releaseStatusA()
      releaseStatusA = null
      await withDeadline(logAEntered, 'O1 fresh log entered', 4000)
      const rowsDuringLog = await tabPage.evaluate(() => document.querySelectorAll('#main .commit-row').length)
      if (rowsDuringLog > 0) failures.push(`(beyond) snapshot commit rows (${rowsDuringLog}) painted on switch while log held`)

      releaseLogA()
      releaseLogA = null
      gitGate = null
      await until(() => tabPage.evaluate(() => document.querySelectorAll('#main .commit-row').length >= 220), 'O1 fresh 220 commits landed', 5000)
      await tabPage.evaluate(() => window.orca.plugin.request('__ping', {}))
      await tabPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

      const afterBeyond = await tabPage.evaluate((h) => ({
        scrollTop: Math.round(document.querySelector('#main')?.scrollTop || 0),
        dockText: document.querySelector('.sheet.dock')?.textContent || '',
        selected: Boolean(document.querySelector(`.commit-row[data-hash="${h}"].selected`))
      }), hash200)
      if (Math.abs(afterBeyond.scrollTop - targetScroll) > 100) {
        failures.push(`(beyond) scroll lost after fresh list: got ${afterBeyond.scrollTop}, expected ~${targetScroll}`)
      }
      if (!afterBeyond.dockText.includes('O1 Commit 21') || !afterBeyond.selected) {
        failures.push(`(beyond) docked commit at row 200 did not reopen: selected=${afterBeyond.selected} dock="${afterBeyond.dockText.slice(0, 60)}"`)
      }

      // Row 5 case: no snapshot dock painted while log is held, restores after fresh log lands
      const nearScroll = await tabPage.evaluate((h) => {
        const main = document.querySelector('#main')
        main.scrollTop = 120
        main.dispatchEvent(new Event('scroll'))
        document.querySelector(`.commit-row[data-hash="${h}"]`)?.click()
        return Math.round(main.scrollTop)
      }, hash5)
      await until(() => tabPage.$eval('.sheet.dock', (s) => s.textContent.includes('O1 Commit 215')).catch(() => false), 'O1 Commit 215 docked', 3000)
      await until(
        () =>
          tabPage.evaluate((k, h, s) => {
            const v = JSON.parse(localStorage.getItem(k) || '{}')
            return v.open === h && Math.abs((v.scroll || 0) - s) < 10
          }, viewKey(o1RepoA), hash5, nearScroll),
        'O1 viewMem saved row 5 scroll and open',
        4000
      )
      activeO1 = o1RepoB
      await tabPage.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => tabPage.$eval('#repoName', (e) => e.textContent === 'o1-repo-b').catch(() => false), 'O1 switched to B for row 5 check', 4000)

      let holdLogA2 = true
      let onLogA2Entered
      const logA2Entered = new Promise((r) => (onLogA2Entered = r))
      const logA2Gate = new Promise((r) => (releaseLogA = r))
      gitGate = async (input) => {
        if (holdLogA2 && input?.op === 'log' && input?.repo === o1RepoA) {
          holdLogA2 = false
          onLogA2Entered()
          await logA2Gate
        }
      }
      activeO1 = o1RepoA
      await tabPage.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(logA2Entered, 'O1 second fresh log entered', 4000)
      await tabPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      const heldNear = await tabPage.evaluate(() => ({
        rows: document.querySelectorAll('#main .commit-row').length,
        hasDock: Boolean(document.querySelector('.sheet.dock'))
      }))
      if (heldNear.rows > 0 || heldNear.hasDock) {
        failures.push(`(row 5) snapshot painted on switch while log held: ${JSON.stringify(heldNear)}`)
      }
      releaseLogA()
      releaseLogA = null
      gitGate = null
      await until(() => tabPage.$eval('.sheet.dock', (s) => s.textContent.includes('O1 Commit 215')).catch(() => false), 'O1 row 5 dock restored after fresh log', 4000)
      const nearRestoredScroll = await tabPage.evaluate(() => Math.round(document.querySelector('#main')?.scrollTop || 0))
      if (Math.abs(nearRestoredScroll - nearScroll) > 30) {
        failures.push(`(row 5) scroll not restored after fresh log: got ${nearRestoredScroll}, expected ~${nearScroll}`)
      }

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseStatusA?.()
      releaseLogA?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      await tabPage?.close().catch(() => {})
    }
  })

  await step('O2 stale snapshot eviction: deleted or non-git folder drops stored snapshot while transient timeout and SSH unreachable keep it', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const o2Base = path.join(root, 'o2-base')
    const o2Deleted = path.join(root, 'o2-deleted')
    const o2NotGit = path.join(root, 'o2-nongit')
    const o2Timeout = path.join(root, 'o2-timeout')
    const o2SshDir = path.join(root, 'o2-ssh-dir')
    const o2Ssh = 'ssh://srv-o2/work/repo'
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    for (const [d, br] of [[o2Base, 'main'], [o2Deleted, 'o2-del-br'], [o2NotGit, 'o2-ng-br'], [o2Timeout, 'o2-to-br'], [o2SshDir, 'o2-ssh-br']]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', br)
      writeFileSync(path.join(d, 'f.txt'), br + '\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + br)
    }

    let activeO2 = o2Base
    let failTimeout = false
    let failSsh = false
    let releaseHoldStatus = null
    const savedGit = handlers['git']
    const savedInside = handlers['repo.inside']
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    await page.evaluate(() => {
      window.__o2Paused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__o2Paused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeO2,
        workspaces: [
          { name: 'o2-base', branch: 'main', path: o2Base, kind: 'worktree' },
          { name: 'o2-deleted', branch: 'o2-del-br', path: o2Deleted, kind: 'worktree' },
          { name: 'o2-nongit', branch: 'o2-ng-br', path: o2NotGit, kind: 'worktree' },
          { name: 'o2-timeout', branch: 'o2-to-br', path: o2Timeout, kind: 'worktree' },
          { name: 'repo', branch: 'o2-ssh-br', path: o2Ssh, host: 'srv-o2', kind: 'worktree' }
        ]
      })
      handlers['repo.inside'] = async (input) => {
        if (input?.path === o2Ssh) return { path: o2Ssh, isRepo: true, children: [] }
        return savedInside(input)
      }
      handlers['git'] = async (input) => {
        if (failTimeout && input?.op === 'status' && input?.repo === o2Timeout) throw new Error('git status timed out after 30 s')
        if (failSsh && input?.op === 'status' && input?.repo === o2Ssh) throw new Error('Could not reach srv-o2 over SSH (Connection timed out).')
        if (input?.repo === o2Ssh) {
          const out = await savedGit({ ...input, repo: o2SshDir })
          if (input.op === 'status' && out) return { ...out, toplevel: o2Ssh }
          return out
        }
        return savedGit(input)
      }

      // Seed snapshots for all 4 test repos and o2Base
      for (const [p, name] of [[o2Deleted, 'o2-deleted'], [o2NotGit, 'o2-nongit'], [o2Timeout, 'o2-timeout'], [o2Ssh, 'repo'], [o2Base, 'o2-base']]) {
        activeO2 = p
        await page.evaluate(() => window.__emitOrca('workspace.changed'))
        await until(() => page.$eval('#repoName', (e, w) => e.textContent === w, name).catch(() => false), `O2 seed ${name}`, 4000)
        await until(() => page.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.status), snapKey(p)), `O2 snap ${name}`, 4000)
      }

      // (1) Deleted folder on disk -> snapshot removed; next visit shows skeleton then error
      rmSync(o2Deleted, { recursive: true, force: true })
      activeO2 = o2Deleted
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#main .empty', (e) => /Could not read this repository|Not a Git repository/.test(e.textContent)).catch(() => false), 'O2 deleted error drawn', 4000)
      const delSnapLeft = await page.evaluate((k) => localStorage.getItem(k) !== null, snapKey(o2Deleted))
      if (delSnapLeft) failures.push('(deleted) snapshot was not removed after deleted folder failed')

      activeO2 = o2Base
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'o2-base').catch(() => false), 'O2 back to base after deleted', 4000)

      let holdDel = true
      let onDelEntered
      const delEntered = new Promise((r) => (onDelEntered = r))
      const delGate = new Promise((r) => (releaseHoldStatus = r))
      gitGate = async (input) => {
        if (holdDel && input?.op === 'status' && input?.repo === o2Deleted) {
          holdDel = false
          onDelEntered()
          await delGate
        }
      }
      activeO2 = o2Deleted
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(delEntered, 'O2 deleted revisit status entered', 4000)
      const delRevisit = await page.evaluate(() => ({
        hasSkel: Boolean(document.querySelector('#main .repo-loading')),
        hasOldBranch: document.body.textContent.includes('o2-del-br')
      }))
      if (!delRevisit.hasSkel || delRevisit.hasOldBranch) {
        failures.push(`(deleted) revisit painted stale snapshot instead of skeleton: ${JSON.stringify(delRevisit)}`)
      }
      releaseHoldStatus()
      releaseHoldStatus = null
      gitGate = null
      await until(() => page.$eval('#main .empty', (e) => /Could not read this repository|Not a Git repository/.test(e.textContent)).catch(() => false), 'O2 deleted revisit error', 4000)

      // (2) Folder exists but .git removed -> "Not a Git repository" -> snapshot removed
      rmSync(path.join(o2NotGit, '.git'), { recursive: true, force: true })
      activeO2 = o2NotGit
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#main .empty', (e) => e.textContent.includes('Not a Git repository')).catch(() => false), 'O2 non-git error drawn', 4000)
      const ngSnapLeft = await page.evaluate((k) => localStorage.getItem(k) !== null, snapKey(o2NotGit))
      if (ngSnapLeft) failures.push('(non-git) snapshot was not removed after not-a-git-repository error')

      // (3) Transient timeout -> snapshot kept
      activeO2 = o2Base
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'o2-base').catch(() => false), 'O2 base before timeout', 4000)
      failTimeout = true
      activeO2 = o2Timeout
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#main .empty', (e) => e.textContent.includes('Could not read this repository')).catch(() => false), 'O2 timeout error drawn', 4000)
      const toSnapKept = await page.evaluate((k) => localStorage.getItem(k) !== null, snapKey(o2Timeout))
      if (!toSnapKept) failures.push('(timeout) snapshot was wrongly removed on transient timeout')

      // (4) Transient SSH unreachable -> snapshot kept
      failSsh = true
      activeO2 = o2Ssh
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#main .empty', (e) => e.textContent.includes('Could not read this repository')).catch(() => false), 'O2 SSH unreachable error drawn', 4000)
      const sshSnapKept = await page.evaluate((k) => localStorage.getItem(k) !== null, snapKey(o2Ssh))
      if (!sshSnapKept) failures.push('(ssh) snapshot was wrongly removed on unreachable remote')

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseHoldStatus?.()
      gitGate = null
      handlers['git'] = savedGit
      handlers['repo.inside'] = savedInside
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        for (const it of window.__o2Paused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__o2Paused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [o2Base, o2Deleted, o2NotGit, o2Timeout, o2Ssh].flatMap((p) => [snapKey(p), viewKey(p)])).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'O2 restored app', 5000).catch(() => {})
    }
  })

  await step('O3a pinned panel: workspace.changed while pinned changes nothing and queues nothing for later unpin', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const o3A = path.join(root, 'o3a-repo-a')
    const o3B = path.join(root, 'o3a-repo-b')
    const o3C = path.join(root, 'o3a-repo-c')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    for (const [d, br] of [[o3A, 'o3a-br-a'], [o3B, 'o3a-br-b'], [o3C, 'o3a-br-c']]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', br)
      writeFileSync(path.join(d, 'f.txt'), br + '\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + br)
    }

    let activeO3 = o3A
    let resolveCalls = 0
    let holdResolve = false
    let onResolveEntered = null
    let releaseResolve = null
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    await page.evaluate(() => {
      window.__o3aPaused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__o3aPaused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => {
        resolveCalls++
        if (holdResolve) {
          holdResolve = false
          onResolveEntered?.()
          await new Promise((r) => (releaseResolve = r))
        }
        return {
          focused: activeO3,
          workspaces: [
            { name: 'o3a-repo-a', branch: 'o3a-br-a', path: o3A, kind: 'worktree' },
            { name: 'o3a-repo-b', branch: 'o3a-br-b', path: o3B, kind: 'worktree' },
            { name: 'o3a-repo-c', branch: 'o3a-br-c', path: o3C, kind: 'worktree' }
          ]
        }
      }
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'o3a-repo-a').catch(() => false), 'O3a A loaded', 4000)

      // Pin A via repository menu
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'O3a repo menu opened', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('o3a-br-a'))?.click())
      await until(() => page.$('.menu').then((x) => !x), 'O3a pin menu closed', 2000)
      await syncBridge('O3a pinned A')

      // workspace.changed to B while pinned: must not call repo.resolve and must stay on A
      const callsBefore = resolveCalls
      activeO3 = o3B
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await syncBridge('O3a after pinned workspace.changed')
      await twoFrames()
      if (resolveCalls !== callsBefore) failures.push(`pinned panel called repo.resolve ${resolveCalls - callsBefore} time(s) on workspace.changed`)
      if ((await page.$eval('#repoName', (e) => e.textContent)) !== 'o3a-repo-a') failures.push('pinned panel switched away from A')

      // Also test with overlay open + closed while pinned: still queues nothing
      await page.keyboard.down('Control')
      await page.keyboard.press('Period')
      await page.keyboard.up('Control')
      await until(() => page.$('.overlay').then(Boolean), 'O3a overlay opened', 2000)
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await page.keyboard.press('Escape')
      await until(() => page.$('.overlay').then((x) => !x), 'O3a overlay closed', 2000)
      await syncBridge('O3a after pinned overlay close')
      await twoFrames()
      if (resolveCalls !== callsBefore) failures.push('pinned panel triggered repo.resolve after overlay closed')

      // Unpin later with focus now on C (not stale B): must do a fresh lookup and never jump to B before lookup returns
      activeO3 = o3C
      holdResolve = true
      const unpinEntered = new Promise((r) => (onResolveEntered = r))
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'O3a unpin menu', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Follow focused workspace'))?.click())
      await withDeadline(unpinEntered, 'O3a unpin fresh repo.resolve entered', 3000)
      const repoWhileHolding = await page.$eval('#repoName', (e) => e.textContent)
      if (repoWhileHolding !== 'o3a-repo-a') failures.push(`unpin jumped to ${repoWhileHolding} before fresh lookup returned`)
      releaseResolve()
      releaseResolve = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'o3a-repo-c').catch(() => false), 'O3a landed on C after unpin', 4000)

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseResolve?.()
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        localStorage.removeItem('gitx.pinnedRepo')
        for (const it of window.__o3aPaused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__o3aPaused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [o3A, o3B, o3C].flatMap((p) => [snapKey(p), viewKey(p)])).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'O3a restored app', 5000).catch(() => {})
    }
  })

  await step('O3c graph.html tab switch: switching repositories shows side skeleton with nothing of old, then new side list after answer', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const o3cA = path.join(root, 'o3c-repo-a')
    const o3cB = path.join(root, 'o3c-repo-b')
    const o3cC = path.join(root, 'o3c-repo-c')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    for (const [d, br] of [[o3cA, 'side-only-a'], [o3cB, 'side-only-b'], [o3cC, 'side-only-c']]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', br)
      writeFileSync(path.join(d, 'f.txt'), br + '\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + br)
    }

    let activeO3c = o3cB
    let releaseGate = null
    let tabPage = null
    const graphHtml = readFileSync(path.join(PLUGIN, 'panel/graph.html'), 'utf8')
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeO3c,
        workspaces: [
          { name: 'o3c-repo-a', branch: 'side-only-a', path: o3cA, kind: 'worktree' },
          { name: 'o3c-repo-b', branch: 'side-only-b', path: o3cB, kind: 'worktree' },
          { name: 'o3c-repo-c', branch: 'side-only-c', path: o3cC, kind: 'worktree' }
        ]
      })
      tabPage = await browser.newPage()
      await tabPage.setViewport({ width: 1280, height: 820 })
      tabPage.on('pageerror', (e) => errors.push('O3c tabPage: ' + String(e)))
      await tabPage.exposeFunction('__orcaRequest', dispatchRequest)
      await tabPage.evaluateOnNewDocument(() => {
        document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'))
        const nativeSI = window.setInterval.bind(window)
        const hostListeners = new Map()
        window.setInterval = (fn, ms, ...a) => (ms === 5000 ? 0 : nativeSI(fn, ms, ...a))
        window.__emitOrca = (name, data) => {
          for (const fn of hostListeners.get(name) || []) fn(data)
        }
        window.orca = Object.freeze({
          api: { major: 1, minor: 3 },
          locale: 'en',
          plugin: {
            request: async (name, input) => {
              const r = await window.__orcaRequest(name, input ?? null)
              if (r.error) throw new Error(r.error)
              return r.out
            },
            on: () => ({ dispose() {} })
          },
          document: { get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: '{}' } }), onDidChange() {} },
          host: { has: () => false, call: async () => ({}) },
          on: (name, fn) => {
            if (!hostListeners.has(name)) hostListeners.set(name, new Set())
            hostListeners.get(name).add(fn)
            return { dispose: () => hostListeners.get(name)?.delete(fn) }
          }
        })
      })
      await tabPage.setRequestInterception(true)
      tabPage.on('request', (req) => (new URL(req.url()).hostname === 'gitx.test' ? req.respond({ status: 200, contentType: 'text/html', body: graphHtml }) : req.respond({ status: 404, body: '' })))
      await tabPage.goto('http://gitx.test/graph.html', { waitUntil: 'domcontentloaded' })

      // Seed snapshot for B then load A
      await until(() => tabPage.$eval('#side', (s) => s.textContent.includes('side-only-b')).catch(() => false), 'O3c B side seeded', 5000)
      await until(() => tabPage.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.refs), snapKey(o3cB)), 'O3c B snap saved', 4000)

      activeO3c = o3cA
      await tabPage.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => tabPage.$eval('#side', (s) => s.textContent.includes('side-only-a') && !s.textContent.includes('side-only-b')).catch(() => false), 'O3c A side shown', 5000)

      // Switch A -> B (B has a snapshot) with B's status/refs held: side list shows skeleton with nothing of A or B snapshot
      let holdB = true
      let onBEntered
      const bEntered = new Promise((r) => (onBEntered = r))
      const bGate = new Promise((r) => (releaseGate = r))
      gitGate = async (input) => {
        if (holdB && input?.repo === o3cB && (input?.op === 'status' || input?.op === 'refs')) {
          onBEntered()
          await bGate
        }
      }
      activeO3c = o3cB
      await tabPage.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(bEntered, 'O3c B worker read entered', 4000)
      await tabPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      const sideHeldB = await tabPage.evaluate(() => ({
        hasSkel: Boolean(document.querySelector('#side .side-skel')),
        hasOldA: document.querySelector('#side')?.textContent.includes('side-only-a') || false,
        hasSnapB: document.querySelector('#side')?.textContent.includes('side-only-b') || false
      }))
      if (!sideHeldB.hasSkel || sideHeldB.hasOldA || sideHeldB.hasSnapB) {
        failures.push(`O3c B switch did not show clean side skeleton while held: ${JSON.stringify(sideHeldB)}`)
      }
      holdB = false
      releaseGate()
      releaseGate = null
      gitGate = null
      await until(() => tabPage.$eval('#side', (s) => s.textContent.includes('side-only-b') && !s.textContent.includes('side-only-a') && !s.querySelector('.side-skel')).catch(() => false), 'O3c B side loaded after release', 4000)

      // Switch B -> uncached C with C's status held: side list shows skeleton with nothing of B
      await tabPage.evaluate((k) => localStorage.removeItem(k), snapKey(o3cC))
      let holdC = true
      let onCEntered
      const cEntered = new Promise((r) => (onCEntered = r))
      const cGate = new Promise((r) => (releaseGate = r))
      gitGate = async (input) => {
        if (holdC && input?.repo === o3cC && input?.op === 'status') {
          holdC = false
          onCEntered()
          await cGate
        }
      }
      activeO3c = o3cC
      await tabPage.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(cEntered, 'O3c C status entered', 4000)
      const sideUncachedC = await tabPage.evaluate(() => ({
        hasSkel: Boolean(document.querySelector('#side .side-skel')),
        hasOldB: document.querySelector('#side')?.textContent.includes('side-only-b') || false
      }))
      if (!sideUncachedC.hasSkel || sideUncachedC.hasOldB) {
        failures.push(`O3c uncached C side list wrong: ${JSON.stringify(sideUncachedC)}`)
      }
      releaseGate()
      releaseGate = null
      gitGate = null
      await until(() => tabPage.$eval('#side', (s) => s.textContent.includes('side-only-c') && !s.textContent.includes('side-only-b')).catch(() => false), 'O3c C side loaded', 4000)

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseGate?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      await tabPage?.close().catch(() => {})
    }
  })

  await step('H2a checkout failure after explicit switch: shows error toast only, no dialog and no retry on old repo', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const h2aA = path.join(root, 'h2a-repo-a')
    const h2aWt = path.join(root, 'h2a-wt')
    const h2aB = path.join(root, 'h2a-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    for (const [d, br] of [[h2aA, 'h2a-main'], [h2aB, 'h2a-br-b']]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', br)
      writeFileSync(path.join(d, 'clash.txt'), 'base\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + br)
    }
    // Branch checked out in another worktree, and branch that clashes with local edits in clash.txt
    gIn(h2aA, 'worktree', 'add', '-q', '-b', 'h2a-wt-br', h2aWt)
    gIn(h2aA, 'switch', '-qc', 'h2a-clash-br')
    writeFileSync(path.join(h2aA, 'clash.txt'), 'branch-version\n')
    gIn(h2aA, 'add', '.')
    gIn(h2aA, 'commit', '-qm', 'clash branch change')
    gIn(h2aA, 'switch', '-q', 'h2a-main')
    // Dirty files in B so B has a distinct file count (3)
    writeFileSync(path.join(h2aB, 'b1.txt'), '1\n')
    writeFileSync(path.join(h2aB, 'b2.txt'), '2\n')
    writeFileSync(path.join(h2aB, 'b3.txt'), '3\n')

    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const failures = []
    let releaseGate = null
    let checkoutCallsA = 0
    const activeWorkspaces = [
      { name: 'h2a-repo-a', branch: 'h2a-main', path: h2aA, kind: 'worktree' },
      { name: 'h2a-repo-b', branch: 'h2a-br-b', path: h2aB, kind: 'worktree' }
    ]
    await page.evaluate(() => {
      window.__h2aPaused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__h2aPaused5s.push(it)
        }
      }
    })
    try {
      handlers['repo.resolve'] = async () => ({ focused: h2aA, workspaces: activeWorkspaces })
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'h2a-repo-a').catch(() => false), 'H2a A loaded', 4000)

      // (1) Branch checked out in another worktree fails after explicit switch to B
      let holdWt = true
      let onWtEntered
      const wtEntered = new Promise((r) => (onWtEntered = r))
      const wtGate = new Promise((r) => (releaseGate = r))
      gitGate = async (input) => {
        if (input?.op === 'checkout' && input?.repo === h2aA) {
          checkoutCallsA++
          if (holdWt) {
            holdWt = false
            onWtEntered()
            await wtGate
          }
        }
      }
      await page.evaluate(() => document.querySelector('#branchLine .branch-chip')?.click())
      await until(() => page.$('.menu').then(Boolean), 'H2a quickSwitch menu for wt-br', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('h2a-wt-br'))?.click())
      await withDeadline(wtEntered, 'H2a wt checkout entered', 4000)

      // Explicitly switch to B via repository menu while checkout on A is in flight
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'H2a repo menu to switch to B (wt)', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('h2a-br-b'))?.click())
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'h2a-repo-b').catch(() => false), 'H2a switched to B (wt)', 4000)
      await until(() => page.$('#main .repo-loading').then((x) => !x), 'H2a B finished loading (wt)', 4000)
      await page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((t) => t.remove()))

      releaseGate()
      releaseGate = null
      gitGate = null
      await until(() => page.evaluate(() => [...document.querySelectorAll('#toasts .toast.error')].some((t) => /another worktree/i.test(t.textContent)) || Boolean(document.querySelector('.overlay .dialog'))), 'H2a wt failure settled', 4000)
      await twoFrames()
      await syncBridge('H2a after wt failure')
      const wtState = await page.evaluate(() => ({
        dialog: document.querySelector('.overlay .dialog')?.textContent.trim() || '',
        toast: [...document.querySelectorAll('#toasts .toast.error')].map((t) => t.textContent.trim()).join(' | '),
        repo: document.querySelector('#repoName')?.textContent || ''
      }))
      if (wtState.dialog) failures.push(`worktree failure opened dialog over B: ${wtState.dialog.slice(0, 120)}`)
      if (!/another worktree/i.test(wtState.toast)) failures.push(`worktree failure missing error toast: ${JSON.stringify(wtState)}`)
      if (wtState.repo !== 'h2a-repo-b') failures.push(`repo changed unexpectedly after worktree failure: ${wtState.repo}`)

      // Close any leftover overlay from red-phase failure before running part (2)
      await page.evaluate(() => document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove())))

      // (2) Collision ("changes that this checkout would overwrite") fails after explicit switch to B
      writeFileSync(path.join(h2aA, 'clash.txt'), 'local-dirty\n')
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'H2a repo menu back to A', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('h2a-main'))?.click())
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'h2a-repo-a').catch(() => false), 'H2a back on A', 4000)
      await until(() => page.$('#main .repo-loading').then((x) => !x), 'H2a A finished loading', 4000)
      await until(() => page.$eval('#tabs', (t) => t.textContent.includes('1')).catch(() => false), 'H2a A shows 1 dirty file', 4000)

      checkoutCallsA = 0
      let holdClash = true
      let onClashEntered
      const clashEntered = new Promise((r) => (onClashEntered = r))
      const clashGate = new Promise((r) => (releaseGate = r))
      gitGate = async (input) => {
        if (input?.op === 'checkout' && input?.repo === h2aA) {
          checkoutCallsA++
          if (holdClash) {
            holdClash = false
            onClashEntered()
            await clashGate
          }
        }
      }
      await page.evaluate(() => document.querySelector('#branchLine .branch-chip')?.click())
      await until(() => page.$('.menu').then(Boolean), 'H2a quickSwitch menu for clash-br', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('h2a-clash-br'))?.click())
      await until(() => page.$('.overlay .co-dialog').then(Boolean), 'H2a pre-checkout changes dialog opened', 2000)
      await page.evaluate(() => document.querySelector('.overlay .co-dialog button[type=submit]')?.click())
      await withDeadline(clashEntered, 'H2a clash checkout entered', 4000)

      // Explicitly switch to B while colliding checkout on A is in flight
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'H2a repo menu to switch to B (clash)', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('h2a-br-b'))?.click())
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'h2a-repo-b').catch(() => false), 'H2a switched to B (clash)', 4000)
      await until(() => page.$('#main .repo-loading').then((x) => !x), 'H2a B finished loading (clash)', 4000)
      await page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((t) => t.remove()))

      releaseGate()
      releaseGate = null
      gitGate = null
      await until(() => page.evaluate(() => [...document.querySelectorAll('#toasts .toast.error')].some((t) => /overwrite/i.test(t.textContent)) || Boolean(document.querySelector('.overlay .co-dialog'))), 'H2a clash failure settled', 4000)
      await twoFrames()
      await syncBridge('H2a after clash failure')
      const clashState = await page.evaluate(() => ({
        dialog: document.querySelector('.overlay .co-dialog')?.textContent.trim() || '',
        toast: [...document.querySelectorAll('#toasts .toast.error')].map((t) => t.textContent.trim()).join(' | '),
        repo: document.querySelector('#repoName')?.textContent || ''
      }))
      if (clashState.dialog) failures.push(`collision failure opened dialog over B: ${clashState.dialog.slice(0, 120)}`)
      if (!/overwrite/i.test(clashState.toast)) failures.push(`collision failure missing error toast: ${JSON.stringify(clashState)}`)
      if (checkoutCallsA !== 1) failures.push(`expected 1 checkout call on A (no retry), got ${checkoutCallsA}`)
      if (readFileSync(path.join(h2aA, 'clash.txt'), 'utf8') !== 'local-dirty\n') failures.push('A local edit was lost')

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseGate?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        localStorage.removeItem('gitx.pinnedRepo')
        for (const it of window.__h2aPaused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__h2aPaused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [h2aA, h2aB].flatMap((p) => [snapKey(p), viewKey(p)])).catch(() => {})
      await page.evaluate(() => document.querySelector('#repoBtn')?.click()).catch(() => {})
      await until(() => page.$('.menu').then(Boolean), 'H2a cleanup repo menu', 2000).catch(() => {})
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Follow focused workspace'))?.click()).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'H2a restored app', 5000)
    }
  })

  await step('H2b full-tab Changes rAF: detached or old-repo callback does not act and setRepo clears changesSel', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const h2bA = path.join(root, 'h2b-repo-a')
    const h2bB = path.join(root, 'h2b-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    for (const [d, br, line] of [[h2bA, 'h2b-br-a', 'from-repo-A'], [h2bB, 'h2b-br-b', 'from-repo-B']]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', br)
      writeFileSync(path.join(d, 'shared.txt'), 'base\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + br)
      writeFileSync(path.join(d, 'shared.txt'), line + '\n')
    }

    let activeH2b = h2bA
    let tabPage = null
    const diffCalls = []
    const graphHtml = readFileSync(path.join(PLUGIN, 'panel/graph.html'), 'utf8')
    const failures = []
    try {
      handlers['repo.resolve'] = async () => ({
        focused: activeH2b,
        workspaces: [
          { name: 'h2b-repo-a', branch: 'h2b-br-a', path: h2bA, kind: 'worktree' },
          { name: 'h2b-repo-b', branch: 'h2b-br-b', path: h2bB, kind: 'worktree' }
        ]
      })
      gitGate = async (input) => {
        if (input?.op === 'diff') diffCalls.push({ repo: path.basename(String(input.repo || '')), file: input.args?.file })
      }
      tabPage = await browser.newPage()
      await tabPage.setViewport({ width: 1280, height: 820 })
      tabPage.on('pageerror', (e) => errors.push('H2b tabPage: ' + String(e)))
      await tabPage.exposeFunction('__orcaRequest', dispatchRequest)
      await tabPage.evaluateOnNewDocument(() => {
        document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'))
        const nativeSI = window.setInterval.bind(window)
        const nativeRAF = window.requestAnimationFrame.bind(window)
        const hostListeners = new Map()
        window.__holdRaf = false
        window.__heldRafs = []
        window.requestAnimationFrame = (fn) => {
          if (window.__holdRaf) {
            window.__heldRafs.push(fn)
            return window.__heldRafs.length
          }
          return nativeRAF(fn)
        }
        window.__flushHeldRafs = () => {
          const list = window.__heldRafs.splice(0)
          for (const fn of list) fn(performance.now())
          return list.length
        }
        window.setInterval = (fn, ms, ...a) => (ms === 5000 ? 0 : nativeSI(fn, ms, ...a))
        window.__emitOrca = (name, data) => {
          for (const fn of hostListeners.get(name) || []) fn(data)
        }
        window.orca = Object.freeze({
          api: { major: 1, minor: 3 },
          locale: 'en',
          plugin: {
            request: async (name, input) => {
              const r = await window.__orcaRequest(name, input ?? null)
              if (r.error) throw new Error(r.error)
              return r.out
            },
            on: () => ({ dispose() {} })
          },
          document: { get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: '{}' } }), onDidChange() {} },
          host: { has: () => false, call: async () => ({}) },
          on: (name, fn) => {
            if (!hostListeners.has(name)) hostListeners.set(name, new Set())
            hostListeners.get(name).add(fn)
            return { dispose: () => hostListeners.get(name)?.delete(fn) }
          }
        })
      })
      await tabPage.setRequestInterception(true)
      tabPage.on('request', (req) => (new URL(req.url()).hostname === 'gitx.test' ? req.respond({ status: 200, contentType: 'text/html', body: graphHtml }) : req.respond({ status: 404, body: '' })))
      await tabPage.goto('http://gitx.test/graph.html', { waitUntil: 'domcontentloaded' })

      await until(() => tabPage.$eval('#repoName', (e) => e.textContent === 'h2b-repo-a').catch(() => false), 'H2b A loaded', 5000)
      await tabPage.evaluate(() => [...document.querySelectorAll('#tabs .tab')].find((t) => t.textContent.includes('Commit'))?.click())
      await until(() => tabPage.$('#main .changes-list .item[data-path="shared.txt"]').then(Boolean), 'H2b A shared.txt listed', 4000)
      await tabPage.click('#main .changes-list .item[data-path="shared.txt"]')
      await until(() => tabPage.$eval('#main .diff-pane', (p) => p.textContent.includes('from-repo-A')).catch(() => false), 'H2b A diff shown', 4000)

      // Capture A's viewChanges rAF by triggering a Changes re-render on A while holding rAF
      await tabPage.evaluate(() => {
        window.__heldRafs.length = 0
        window.__holdRaf = true
        document.querySelector('#main .view-toggle')?.click()
      })
      await until(() => tabPage.evaluate(() => window.__heldRafs.length > 0), 'H2b A rAF captured', 3000)
      await tabPage.evaluate(() => {
        window.__holdRaf = false
      })

      // Switch to B and open B's Commit tab (which also has shared.txt)
      const callsBeforeSwitch = diffCalls.length
      await tabPage.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => tabPage.$('.menu').then(Boolean), 'H2b repo menu', 2000)
      await tabPage.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('h2b-br-b'))?.click())
      await until(() => tabPage.$eval('#repoName', (e) => e.textContent === 'h2b-repo-b').catch(() => false), 'H2b B loaded', 5000)
      await until(() => tabPage.$('#main .repo-loading').then((x) => !x), 'H2b B skeleton cleared', 4000)
      await tabPage.evaluate(() => [...document.querySelectorAll('#tabs .tab')].find((t) => t.textContent.includes('Commit'))?.click())
      await until(() => tabPage.$('#main .changes-list .item[data-path="shared.txt"]').then(Boolean), 'H2b B shared.txt listed', 4000)
      await tabPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      await withDeadline(tabPage.evaluate(() => window.__orcaRequest('__ping', null)), 'H2b switch bridge sync')

      // (1) setRepo must have cleared state.changesSel so B does not auto-select A's file
      const paneAfterSwitch = await tabPage.$eval('#main .diff-pane', (p) => p.textContent)
      const diffsAfterSwitch = diffCalls.slice(callsBeforeSwitch)
      if (paneAfterSwitch.includes('from-repo-B') || paneAfterSwitch.includes('from-repo-A') || diffsAfterSwitch.length > 0) {
        failures.push(`B auto-selected A's changesSel after repo switch: diffs=${JSON.stringify(diffsAfterSwitch)} pane=${JSON.stringify(paneAfterSwitch.slice(0, 120))}`)
      }

      // (2) Now fire A's held rAF callback while B's Commit tab is live: must not click A's detached row or load A's diff into B's pane
      const callsBeforeRaf = diffCalls.length
      const fired = await tabPage.evaluate(() => window.__flushHeldRafs())
      if (!fired) failures.push('no held rAF callback from A to fire')
      await tabPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      await withDeadline(tabPage.evaluate(() => window.__orcaRequest('__ping', null)), 'H2b stale rAF bridge sync')
      const diffsFromStaleRaf = diffCalls.slice(callsBeforeRaf)
      const paneAfterRaf = await tabPage.$eval('#main .diff-pane', (p) => p.textContent)
      if (diffsFromStaleRaf.length > 0 || paneAfterRaf.includes('from-repo-A')) {
        failures.push(`stale A rAF acted over B: diffs=${JSON.stringify(diffsFromStaleRaf)} pane=${JSON.stringify(paneAfterRaf.slice(0, 120))}`)
      }

      // (3) Same repo, detached view: select shared.txt on B, capture rAF, switch to Graph tab before rAF fires -> no diff request or sheet
      await tabPage.click('#main .changes-list .item[data-path="shared.txt"]')
      await until(() => tabPage.$eval('#main .diff-pane', (p) => p.textContent.includes('from-repo-B')).catch(() => false), 'H2b B diff shown', 4000)
      await tabPage.evaluate(() => {
        window.__heldRafs.length = 0
        window.__holdRaf = true
        document.querySelector('#main .view-toggle')?.click()
      })
      await until(() => tabPage.evaluate(() => window.__heldRafs.length > 0), 'H2b B rAF captured', 3000)
      await tabPage.evaluate(() => {
        window.__holdRaf = false
      })
      await tabPage.evaluate(() => [...document.querySelectorAll('#tabs .tab')].find((t) => t.textContent.includes('Graph'))?.click())
      await until(() => tabPage.$('#main .diff-pane').then((x) => !x), 'H2b switched to Graph tab', 3000)
      const callsBeforeDetachedRaf = diffCalls.length
      await tabPage.evaluate(() => window.__flushHeldRafs())
      await tabPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      await withDeadline(tabPage.evaluate(() => window.__orcaRequest('__ping', null)), 'H2b detached rAF bridge sync')
      const detachedDiffs = diffCalls.slice(callsBeforeDetachedRaf)
      const sheetOpened = await tabPage.$('.sheet').then(Boolean)
      if (detachedDiffs.length > 0 || sheetOpened) {
        failures.push(`detached same-repo rAF acted on Graph tab: diffs=${JSON.stringify(detachedDiffs)} sheetOpened=${sheetOpened}`)
      }

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      gitGate = null
      handlers['repo.resolve'] = realResolve
      await tabPage?.evaluate((keys) => {
        localStorage.removeItem('gitx.changesView')
        for (const k of keys) localStorage.removeItem(k)
      }, [h2bA, h2bB].flatMap((p) => ['gitx.snap.' + p.replace(/\\/g, '/').toLowerCase(), 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()])).catch(() => {})
      await tabPage?.close().catch(() => {})
    }
  })

  await step('H3a setRepo(null): clears main view and side list at once so no row of A survives or acts on B', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const h3aA = path.join(root, 'h3a-repo-a')
    const h3aB = path.join(root, 'h3a-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    for (const [d, br, file] of [[h3aA, 'h3a-br-a', 'only-a.txt'], [h3aB, 'h3a-br-b', 'only-b.txt']]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', br)
      writeFileSync(path.join(d, file), 'base\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + br)
      writeFileSync(path.join(d, file), 'dirty-' + br + '\n')
    }

    let tabPage = null
    let releaseResolve2 = null
    let releaseStatusB = null
    const discardOnB = []
    const graphHtml = readFileSync(path.join(PLUGIN, 'panel/graph.html'), 'utf8')
    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const workspaces = [
      { name: 'h3a-repo-a', branch: 'h3a-br-a', path: h3aA, kind: 'worktree' },
      { name: 'h3a-repo-b', branch: 'h3a-br-b', path: h3aB, kind: 'worktree' }
    ]
    let resolveFn = async () => ({ focused: h3aB, workspaces })
    const failures = []
    try {
      handlers['repo.resolve'] = async () => resolveFn()
      tabPage = await browser.newPage()
      await tabPage.setViewport({ width: 1280, height: 820 })
      tabPage.on('pageerror', (e) => errors.push('H3a tabPage: ' + String(e)))
      await tabPage.exposeFunction('__orcaRequest', dispatchRequest)
      await tabPage.evaluateOnNewDocument(() => {
        document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'))
        const nativeSI = window.setInterval.bind(window)
        const hostListeners = new Map()
        window.setInterval = (fn, ms, ...a) => (ms === 5000 ? 0 : nativeSI(fn, ms, ...a))
        window.__emitOrca = (name, data) => {
          for (const fn of hostListeners.get(name) || []) fn(data)
        }
        window.orca = Object.freeze({
          api: { major: 1, minor: 3 },
          locale: 'en',
          plugin: {
            request: async (name, input) => {
              const r = await window.__orcaRequest(name, input ?? null)
              if (r.error) throw new Error(r.error)
              return r.out
            },
            on: () => ({ dispose() {} })
          },
          document: { get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: '{}' } }), onDidChange() {} },
          host: { has: () => false, call: async () => ({}) },
          on: (name, fn) => {
            if (!hostListeners.has(name)) hostListeners.set(name, new Set())
            hostListeners.get(name).add(fn)
            return { dispose: () => hostListeners.get(name)?.delete(fn) }
          }
        })
      })
      await tabPage.setRequestInterception(true)
      tabPage.on('request', (req) => (new URL(req.url()).hostname === 'gitx.test' ? req.respond({ status: 200, contentType: 'text/html', body: graphHtml }) : req.respond({ status: 404, body: '' })))
      await tabPage.goto('http://gitx.test/graph.html', { waitUntil: 'domcontentloaded' })

      // Seed snapshot for B so setRepo(B) from null uses B's snapshot without forcing a skeleton
      await until(() => tabPage.$eval('#side', (s) => s.textContent.includes('h3a-br-b')).catch(() => false), 'H3a B seeded', 5000)
      await until(() => tabPage.evaluate((k) => Boolean(JSON.parse(localStorage.getItem(k) || 'null')?.status), snapKey(h3aB)), 'H3a B snapshot saved', 4000)

      // Switch to A and show A's Changes tab
      resolveFn = async () => ({ focused: h3aA, workspaces })
      await tabPage.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => tabPage.$eval('#repoName', (e) => e.textContent === 'h3a-repo-a').catch(() => false), 'H3a A loaded', 5000)
      await tabPage.evaluate(() => [...document.querySelectorAll('#tabs .tab')].find((t) => t.textContent.includes('Commit'))?.click())
      await until(() => tabPage.$('#main .changes-list .item[data-path="only-a.txt"]').then(Boolean), 'H3a A Changes row visible', 4000)
      await until(() => tabPage.$eval('#side', (s) => s.textContent.includes('h3a-br-a')).catch(() => false), 'H3a A side list visible', 4000)

      // Next repo.resolve returns none (null); following repo.resolve returns B with B's status held
      let resolveStep = 0
      let onResolve2Entered
      const resolve2Entered = new Promise((r) => (onResolve2Entered = r))
      const resolve2Gate = new Promise((r) => (releaseResolve2 = r))
      resolveFn = async () => {
        resolveStep++
        if (resolveStep === 1) return { focused: null, workspaces: [] }
        if (resolveStep === 2) {
          onResolve2Entered()
          await resolve2Gate
          return { focused: h3aB, workspaces }
        }
        return { focused: h3aB, workspaces }
      }
      let holdStatusB = true
      let onStatusBEntered
      const statusBEntered = new Promise((r) => (onStatusBEntered = r))
      const statusBGate = new Promise((r) => (releaseStatusB = r))
      gitGate = async (input) => {
        if (input?.op === 'discard' && input?.repo === h3aB) discardOnB.push(input.args)
        if (holdStatusB && input?.op === 'status' && input?.repo === h3aB) {
          holdStatusB = false
          onStatusBEntered()
          await statusBGate
        }
      }

      await tabPage.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(resolve2Entered, 'H3a second repo.resolve entered after null', 4000)
      await tabPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      const afterNull = await tabPage.evaluate(() => ({
        repoName: document.querySelector('#repoName')?.textContent || '',
        hasRowA: Boolean(document.querySelector('#main .item[data-path="only-a.txt"]')),
        hasNoRepo: document.querySelector('#main')?.textContent.includes('No repository') || false,
        hasSideA: document.querySelector('#side')?.textContent.includes('h3a-br-a') || false
      }))
      if (afterNull.hasRowA || afterNull.hasSideA || !afterNull.hasNoRepo) {
        failures.push(`setRepo(null) left old controls in page: ${JSON.stringify(afterNull)}`)
      }

      // Release second lookup returning B while B's status is held
      releaseResolve2()
      releaseResolve2 = null
      await withDeadline(statusBEntered, 'H3a B status entered while held', 4000)
      await tabPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      const duringHeldB = await tabPage.evaluate(() => ({
        hasRowA: Boolean(document.querySelector('#main .item[data-path="only-a.txt"]')),
        hasDiscardA: Boolean(document.querySelector('#main .item[data-path="only-a.txt"] [title="Discard changes"]')),
        hasSideA: document.querySelector('#side')?.textContent.includes('h3a-br-a') || false
      }))
      if (duringHeldB.hasRowA || duringHeldB.hasSideA) {
        failures.push(`A row or side item still in page while B status held: ${JSON.stringify(duringHeldB)}`)
        if (duringHeldB.hasDiscardA) {
          await tabPage.evaluate(() => document.querySelector('#main .item[data-path="only-a.txt"] [title="Discard changes"]')?.click())
          await until(() => tabPage.$('.overlay .dialog .btn.danger').then(Boolean), 'H3a discard confirm', 2000).catch(() => {})
          await tabPage.evaluate(() => document.querySelector('.overlay .dialog .btn.danger')?.click())
          await withDeadline(tabPage.evaluate(() => window.__orcaRequest('__ping', null)), 'H3a discard bridge sync')
          if (discardOnB.length) failures.push(`stale row of A sent discard request to B: ${JSON.stringify(discardOnB)}`)
        }
      }

      releaseStatusB()
      releaseStatusB = null
      gitGate = null
      await until(() => tabPage.$eval('#repoName', (e) => e.textContent === 'h3a-repo-b').catch(() => false), 'H3a B settled', 4000)
      await until(() => tabPage.$('#main .changes-list .item[data-path="only-b.txt"]').then(Boolean), 'H3a B changes loaded', 4000)
      if (discardOnB.length) failures.push(`discard request reached B: ${JSON.stringify(discardOnB)}`)

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseResolve2?.()
      releaseStatusB?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      await tabPage?.evaluate((keys) => {
        for (const k of keys) localStorage.removeItem(k)
      }, [h3aA, h3aB].flatMap((p) => [snapKey(p), viewKey(p)])).catch(() => {})
      await tabPage?.close().catch(() => {})
    }
  })

  await step('H3b followFocusOnce + F5 race: resolving back to A before B status finishes refreshes A with no stuck skeleton', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const h3bA = path.join(root, 'h3b-repo-a')
    const h3bB = path.join(root, 'h3b-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    for (const [d, br, file] of [[h3bA, 'h3b-br-a', 'a-init.txt'], [h3bB, 'h3b-br-b', 'b-init.txt']]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', br)
      writeFileSync(path.join(d, file), br + '\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + br)
    }
    writeFileSync(path.join(h3bA, 'a-init.txt'), 'initial-dirty-a\n')

    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const workspaces = [
      { name: 'h3b-repo-a', branch: 'h3b-br-a', path: h3bA, kind: 'worktree' },
      { name: 'h3b-repo-b', branch: 'h3b-br-b', path: h3bB, kind: 'worktree' }
    ]
    let releaseFollow = null
    let releaseStatusB = null
    const failures = []
    await page.evaluate(() => {
      window.__h3bPaused = []
      for (const it of window.__allIntervals) {
        if ((it.ms === 5000 || it.ms === 4000) && !it.cleared) {
          clearInterval(it.id)
          window.__h3bPaused.push(it)
        }
      }
    })
    try {
      let resolveFn = async () => ({ focused: h3bA, workspaces })
      handlers['repo.resolve'] = async () => resolveFn()
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'h3b-repo-a').catch(() => false), 'H3b A loaded', 4000)
      await clickTab('Changes')
      await until(() => page.$('#main .item[data-path="a-init.txt"]').then(Boolean), 'H3b A initial Changes visible', 4000)

      // Lookup 1 (followFocusOnce): held, resolves to A. Lookup 2 (F5 full refresh): resolves immediately to B.
      let resolveNum = 0
      let onFollowEntered
      const followEntered = new Promise((r) => (onFollowEntered = r))
      const followGate = new Promise((r) => (releaseFollow = r))
      resolveFn = async () => {
        resolveNum++
        if (resolveNum === 1) {
          onFollowEntered()
          await followGate
          return { focused: h3bA, workspaces }
        }
        return { focused: h3bB, workspaces }
      }
      let holdStatusB = true
      let onStatusBEntered
      const statusBEntered = new Promise((r) => (onStatusBEntered = r))
      const statusBGate = new Promise((r) => (releaseStatusB = r))
      gitGate = async (input) => {
        if (holdStatusB && input?.op === 'status' && input?.repo === h3bB) {
          holdStatusB = false
          onStatusBEntered()
          await statusBGate
        }
      }

      // Start held follow lookup returning A
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await withDeadline(followEntered, 'H3b follow lookup entered', 4000)

      // F5 resolves B and starts B's status read
      await page.keyboard.press('F5')
      await withDeadline(statusBEntered, 'H3b F5 B status entered', 4000)

      // Add a new untracked file in A so we prove A's view is freshly read after switching back
      writeFileSync(path.join(h3bA, 'fresh-a.txt'), 'fresh\n')

      // Release follow lookup returning A BEFORE B's status finishes
      releaseFollow()
      releaseFollow = null
      await syncBridge('H3b after A follow released')
      await twoFrames()

      // Now release B's status read
      releaseStatusB()
      releaseStatusB = null
      gitGate = null

      // Wait for A's fresh view to render with no loading skeleton
      try {
        await until(
          () =>
            page.evaluate(
              () =>
                document.querySelector('#repoName')?.textContent === 'h3b-repo-a' &&
                !document.querySelector('#main .repo-loading') &&
                Boolean(document.querySelector('#main .item[data-path="fresh-a.txt"]'))
            ),
          'H3b A fresh view without skeleton',
          3000
        )
      } catch (e) {
        const stuck = await page.evaluate(() => ({
          repoName: document.querySelector('#repoName')?.textContent || '',
          hasSkel: Boolean(document.querySelector('#main .repo-loading')),
          hasFreshA: Boolean(document.querySelector('#main .item[data-path="fresh-a.txt"]'))
        }))
        failures.push(`panel stuck after follow-back-to-A race: ${JSON.stringify(stuck)}`)
      }

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseFollow?.()
      releaseStatusB?.()
      gitGate = null
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        for (const it of window.__h3bPaused || []) window.setInterval(it.fn, it.ms)
        delete window.__h3bPaused
        for (const k of keys) localStorage.removeItem(k)
      }, [h3bA, h3bB].flatMap((p) => [snapKey(p), viewKey(p)])).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'H3b restored app', 5000)
    }
  })

  await step('H4 setRepo closes overlays before saving draft: AI message dialog edits survive switch to B and back to A', async () => {
    const withDeadline = (p, label, ms = 5000) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out: ' + label)), ms))])
    const h4A = path.join(root, 'h4-repo-a')
    const h4B = path.join(root, 'h4-repo-b')
    const gIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
    for (const [d, br, file] of [[h4A, 'h4-br-a', 'a.txt'], [h4B, 'h4-br-b', 'b.txt']]) {
      mkdirSync(d, { recursive: true })
      gIn(d, 'init', '-q', '-b', br)
      writeFileSync(path.join(d, file), 'base\n')
      gIn(d, 'add', '.')
      gIn(d, 'commit', '-qm', 'init ' + br)
      writeFileSync(path.join(d, file), 'dirty-' + br + '\n')
    }

    const snapKey = (p) => 'gitx.snap.' + p.replace(/\\/g, '/').toLowerCase()
    const viewKey = (p) => 'gitx.view.' + p.replace(/\\/g, '/').toLowerCase()
    const workspaces = [
      { name: 'h4-repo-a', branch: 'h4-br-a', path: h4A, kind: 'worktree' },
      { name: 'h4-repo-b', branch: 'h4-br-b', path: h4B, kind: 'worktree' }
    ]
    const realAiSettings = handlers['ai.settings']
    let releaseResolve = null
    const failures = []
    await page.evaluate(() => {
      window.__h4Paused5s = []
      for (const it of window.__allIntervals) {
        if (it.ms === 5000 && !it.cleared) {
          clearInterval(it.id)
          window.__h4Paused5s.push(it)
        }
      }
    })
    try {
      handlers['ai.settings'] = async () => ({
        agent: 'claude',
        agents: [{ id: 'claude', name: 'Claude Code', available: true }]
      })
      let activeH4 = h4A
      let holdResolve = false
      let onResolveEntered = null
      handlers['repo.resolve'] = async () => {
        if (holdResolve) {
          holdResolve = false
          onResolveEntered?.()
          await new Promise((r) => (releaseResolve = r))
        }
        return { focused: activeH4, workspaces }
      }

      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'h4-repo-a').catch(() => false), 'H4 A loaded', 4000)
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'H4 A commit box visible', 4000)
      // Ensure A starts with an empty draft
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        ta.value = ''
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      })

      // Pin A, then start Follow focused workspace (held) pointing to B
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'H4 pin menu', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('h4-br-a'))?.click())
      await until(() => page.$('.menu').then((x) => !x), 'H4 pin menu closed', 2000)
      await syncBridge('H4 pinned A')

      activeH4 = h4B
      holdResolve = true
      const resolveEntered = new Promise((r) => (onResolveEntered = r))
      await page.evaluate(() => document.querySelector('#repoBtn')?.click())
      await until(() => page.$('.menu').then(Boolean), 'H4 follow menu', 2000)
      await page.evaluate(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Follow focused workspace'))?.click())
      await withDeadline(resolveEntered, 'H4 Follow focused lookup entered', 4000)

      // Open AI message dialog on A while switch lookup is in flight and enter a message
      await page.evaluate(() => document.querySelector('#main .commit-box button[title="Generate a commit message with AI"]')?.click())
      await until(() => page.$('.overlay .ai-dialog .ai-result').then(Boolean), 'H4 AI message dialog open', 2000)
      const expectedMsg = 'feat: draft from AI dialog on A'
      await page.evaluate((msg) => {
        const r = document.querySelector('.overlay .ai-dialog .ai-result')
        r.value = msg
        r.dispatchEvent(new Event('input', { bubbles: true }))
      }, expectedMsg)

      // Release lookup returning B: setRepo(B) must close overlays first, then save A's draft
      releaseResolve()
      releaseResolve = null
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'h4-repo-b').catch(() => false), 'H4 switched to B', 4000)
      await until(() => page.$('#main .repo-loading').then((x) => !x), 'H4 B finished loading', 4000)
      await clickTab('Changes')
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'H4 B commit box visible', 4000)
      const draftOnB = await page.$eval('#main .commit-box textarea', (t) => t.value)
      if (draftOnB !== '') failures.push(`A's AI draft leaked into B: ${JSON.stringify(draftOnB)}`)

      // Switch back to A: the AI message must be in A's draft
      activeH4 = h4A
      await page.evaluate(() => window.__emitOrca('workspace.changed'))
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'h4-repo-a').catch(() => false), 'H4 switched back to A', 4000)
      await until(() => page.$('#main .repo-loading').then((x) => !x), 'H4 A finished loading', 4000)
      await until(() => page.$('#main .commit-box textarea').then(Boolean), 'H4 A commit box visible again', 4000)
      const draftOnA = await page.$eval('#main .commit-box textarea', (t) => t.value)
      if (draftOnA !== expectedMsg) failures.push(`expected A draft ${JSON.stringify(expectedMsg)}, got ${JSON.stringify(draftOnA)}`)

      // Clear A's draft before leaving
      await page.evaluate(() => {
        const ta = document.querySelector('#main .commit-box textarea')
        if (ta) {
          ta.value = ''
          ta.dispatchEvent(new Event('input', { bubbles: true }))
        }
      })

      if (failures.length) throw new Error(failures.join(' | '))
    } finally {
      releaseResolve?.()
      handlers['ai.settings'] = realAiSettings
      handlers['repo.resolve'] = realResolve
      focusedRepo = repo
      await page.evaluate((keys) => {
        document.querySelectorAll('.overlay, .menu').forEach((e) => (e.dispose?.(), e.remove()))
        localStorage.removeItem('gitx.pinnedRepo')
        localStorage.removeItem('gitx.aiPrefs')
        for (const it of window.__h4Paused5s || []) window.setInterval(it.fn, it.ms)
        delete window.__h4Paused5s
        for (const k of keys) localStorage.removeItem(k)
      }, [h4A, h4B].flatMap((p) => [snapKey(p), viewKey(p)])).catch(() => {})
      await page.evaluate(() => window.__emitOrca('workspace.changed')).catch(() => {})
      await until(() => page.$eval('#repoName', (e) => e.textContent === 'app').catch(() => false), 'H4 restored app', 5000)
    }
  })

  if (errors.length) results.push([false, 'page errors: ' + errors.join(' | ')]), console.log('FAIL  page errors', errors)
} catch (e) {
  results.push([false, 'crash'])
  console.log('CRASH', e.stack)
} finally {
  await browser?.close()
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {}
}
const passed = results.filter((r) => r[0]).length
console.log(`${passed}/${results.length} passed`)
process.exit(passed === results.length ? 0 : 1)
