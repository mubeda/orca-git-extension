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
process.env.GITX_NO_BROWSER = '1'
process.env.GITX_CACHE = 'off'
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
  await page.exposeFunction('__orcaRequest', async (name, input) => {
    try {
      if (name === 'reviews.list') return (slowReviews && (await new Promise((res) => setTimeout(res, slowReviews))), { out: fakeReviews })
      if (slowStatus && name === 'git' && input?.op === 'status') await new Promise((res) => setTimeout(res, slowStatus))
      if (rewrite && !RAW.has(name)) input = Object.fromEntries(Object.entries(input || {}).map(([k, v]) => [k, v === rewrite.from ? rewrite.to : v]))
      return { out: await handlers[name](input) }
    } catch (e) {
      return { error: e.message }
    }
  })
  await page.evaluateOnNewDocument(() => {
    document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'))
    window.orca = Object.freeze({
      api: { major: 1, minor: 3 },
      locale: 'en',
      plugin: {
        request: async (name, input) => {
          const r = await window.__orcaRequest(name, input ?? null)
          if (r.error) throw new Error(r.error)
          return r.out
        }
      },
      host: { has: () => false, call: async () => ({}) },
      on: () => ({ dispose() {} })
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
