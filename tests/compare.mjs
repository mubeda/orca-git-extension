// Compare mode browser suite: built panel/graph.html in headless Chrome wired to the real worker
// on a throwaway repository with isolated git config and hidden gh/glab/Orca.
//   node compare.mjs <plugin folder> <shots folder>
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import puppeteer from 'puppeteer-core'

const PLUGIN = process.argv[2]
const SHOTS = process.argv[3]
mkdirSync(SHOTS, { recursive: true })
const CHROME =
  process.env.CHROME ||
  {
    win32: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  }[process.platform] ||
  '/usr/bin/google-chrome'

const root = mkdtempSync(path.join(tmpdir(), 'gitx-cmp-'))
const GLOBAL_CFG = path.join(root, 'global.gitconfig')
writeFileSync(GLOBAL_CFG, '[user]\n\tname = Compare Tester\n\temail = compare@e2e.test\n')
process.env.GIT_CONFIG_GLOBAL = GLOBAL_CFG
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONTROL_ORCA_BIN = fileURLToPath(new URL('./fake-orca.mjs', import.meta.url))
process.env.GIT_CONTROL_GH_BIN = path.join(root, 'no-gh')
process.env.GIT_CONTROL_GLAB_BIN = path.join(root, 'no-glab')
process.env.PATH = process.env.PATH.split(path.delimiter)
  .filter((d) => !['gh.exe', 'glab.exe', 'gh', 'glab'].some((b) => { try { return statSync(path.join(d, b)).isFile() } catch { return false } }))
  .join(path.delimiter)
process.env.GITX_NO_BROWSER = '1'

let browser = null
const results = []
let fails = 0

function check(cond, name, detail = '') {
  if (!cond) fails++
  results.push({ ok: !!cond, name, detail })
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${!cond && detail ? ' :: ' + detail : ''}`)
}

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// Hardcoded baseline expectations for the primary stash (never read from the page).
const PRIMARY_BASELINE = [
  { path: 'a.txt', dir: '', name: 'a.txt', kind: 'changed', del: [3], add: [3], hunks: ['Lines 1–5'] },
  { path: 'b.txt', dir: '', name: 'b.txt', kind: 'changed', del: [3], add: [3, 4, 5, 6], hunks: ['Lines 1–8'] },
  { path: 'dir/wide.txt', dir: 'dir/', name: 'wide.txt', kind: 'changed', del: [2], add: [2], hunks: ['Lines 1–3'] },
  { path: 'long.txt', dir: '', name: 'long.txt', kind: 'changed', del: [100], add: [100], hunks: ['Lines 97–103'] },
  { path: 'sub/untracked.txt', dir: 'sub/', name: 'untracked.txt', kind: 'new', del: [], add: [1, 2], hunks: ['Lines 1–2'] }
]

try {
  const repo = path.join(root, 'app')
  mkdirSync(repo, { recursive: true })
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim()
  g('init', '-q', '-b', 'main')
  g('config', 'user.name', 'Compare Tester')
  g('config', 'user.email', 'compare@e2e.test')
  g('config', 'core.autocrlf', 'false')

  const write = (rel, content) => {
    const full = path.join(repo, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }

  write('a.txt', 'line 1\nline 2\nline 3 old\nline 4\nline 5\n')
  write('b.txt', 'b1\nb2\nreplace me\nb4\nb5\n')
  write('dir/wide.txt', `short start\n${'x'.repeat(140)}old_token${'y'.repeat(151)}\nshort end\n`)
  write('long.txt', Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
  write('work.txt', Array.from({ length: 60 }, (_, i) => `w${i + 1}`).join('\n') + '\n')
  write('work2.txt', 'z1\nz2\n')
  // Files for Rich stash (Task 2.3)
  write('deleted.txt', 'del 1\ndel 2\ndel 3\n')
  write('empty_del.txt', '')
  write('pure_old.txt', 'p1\np2\np3\np4\np5\np6\n')
  write('mod_old.txt', Array.from({ length: 10 }, (_, i) => `mod line ${i + 1}`).join('\n') + '\n')
  write(
    'unequal.txt',
    Array.from({ length: 40 }, (_, i) => {
      if (i === 1) return `old_prefix_${'a'.repeat(135)}_end`
      if (i === 34) return 'short old'
      return `u line ${i + 1}`
    }).join('\n') + '\n'
  )
  const pngOld = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  )
  const pngNew = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  )
  write('pic.png', pngOld)
  write('pic2.png', pngOld)
  write('blob.bin', Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x00, 0xff]))
  const rwOld = Array.from({ length: 60 }, (_, i) => {
    if (i === 1) return 'version = 0.1.8'
    if (i === 3) return 'alpha beta gamma delta epsilon'
    return `row ${i + 1} original`
  }).join('\n') + '\n'
  write('rewrite.txt', rwOld)
  g('add', '.')
  g('commit', '-qm', 'Initial fixture')

  // Empty-delete stash (kept separate from Rich stash so git does not pair empty_del.txt with empty.txt as a 100% rename)
  rmSync(path.join(repo, 'empty_del.txt'))
  g('stash', 'push', '-u', '-m', 'Empty delete stash')

  // Images-only stash (for eager Unified image fetch check when an image is first)
  write('pic.png', pngNew)
  write('pic2.png', pngNew)
  g('stash', 'push', '-u', '-m', 'Images stash')

  // Rich stash (Task 2.3): added, deleted, empty new, pure rename, rename with change, PNG, binary, unequal widths, rewritten + tall scrollable lines
  write('added.txt', `add 1\n${'w'.repeat(400)}\nadd 3\n`)
  write('empty.txt', '')
  rmSync(path.join(repo, 'deleted.txt'))
  g('mv', 'pure_old.txt', 'pure_new.txt')
  g('mv', 'mod_old.txt', 'mod_new.txt')
  write(
    'mod_new.txt',
    Array.from({ length: 10 }, (_, i) => (i === 4 ? 'mod line 5 edited' : `mod line ${i + 1}`)).join('\n') + '\n'
  )
  write(
    'unequal.txt',
    Array.from({ length: 40 }, (_, i) => {
      if (i === 1) return `new_prefix_${'b'.repeat(485)}_end`
      if (i === 34) return 'short new'
      return `u line ${i + 1}`
    }).join('\n') + '\n'
  )
  write('pic.png', pngNew)
  write('blob.bin', Buffer.from([0x00, 0x09, 0x08, 0x07, 0x06, 0x00, 0xfe]))
  const rwNew = Array.from({ length: 60 }, (_, i) => {
    if (i === 1) return 'version = 0.1.17'
    if (i === 3) return '12345 67890 !@#$% ^&*() ====='
    if (i % 4 === 0) return `row ${i + 1} updated`
    return `row ${i + 1} original`
  }).join('\n') + '\n'
  write('rewrite.txt', rwNew)
  g('stash', 'push', '-u', '-m', 'Rich stash')

  // Earlier stash with the same subject as Primary stash (for Task 2.2 same-subject selection reset check).
  write('a.txt', 'line 1\nline 2\ndup change\nline 4\nline 5\n')
  write('b.txt', 'b1\nb2\ndup b\nb4\nb5\n')
  g('stash', 'push', '-u', '-m', 'Primary stash')

  // Primary stash (stash@{0}): 3 changed tracked files, 1 tracked file with 300-char line, and 1 untracked file.
  write('a.txt', 'line 1\nline 2\nline 3 new\nline 4\nline 5\n')
  write('b.txt', 'b1\nb2\nadded 1\nadded 2\nadded 3\nadded 4\nb4\nb5\n')
  write('dir/wide.txt', `short start\n${'x'.repeat(140)}new_token${'y'.repeat(151)}\nshort end\n`)
  const longNew = Array.from({ length: 200 }, (_, i) => (i === 99 ? 'line 100 changed' : `line ${i + 1}`)).join('\n') + '\n'
  write('long.txt', longNew)
  write('sub/untracked.txt', 'hello\nworld\n')
  g('stash', 'push', '-u', '-m', 'Primary stash')

  // Unstaged working-tree changes for Changes tab checks (one merged tall hunk in work.txt so .cmp-panes scrolls).
  write(
    'work.txt',
    Array.from({ length: 60 }, (_, i) => (i % 5 === 1 ? `w${i + 1} changed` : `w${i + 1}`)).join('\n') + '\n'
  )
  write('work2.txt', 'z1\nz2 changed\n')

  const REPO = repo.replace(/\\/g, '/')

  const { default: activate, signTab } = await import(pathToFileURL(path.join(PLUGIN, 'worker/main.mjs')).href)
  const handlers = {}
  handlers['test.sign'] = async (d) => ({ ...d, sig: await signTab(d) }) // the tab file as the worker writes it: signed
  const settings = { keepGraphOpen: false }
  activate({
    api: { major: 1, minor: 3 },
    log() {},
    panels: { handle: (n, f) => (handlers[n] = f), post() {} },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    host: {
      has: (m) => ['settings.get', 'settings.set', 'workspace.readContext', 'workspace.list'].includes(m),
      call: async (m, p) => {
        if (m === 'settings.get') return { settings }
        if (m === 'settings.set') return ((settings[p.key] = p.value), { ok: true })
        if (m === 'workspace.readContext') return null
        if (m === 'workspace.list') return { workspaces: [], truncated: false }
        return {}
      }
    }
  })

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--window-size=1680,950'] })
  const page = await browser.newPage()
  await page.setViewport({ width: 1680, height: 950 })
  const consoleErrors = []
  page.on('pageerror', (e) => consoleErrors.push(String(e)))
  page.on('console', (m) => m.type() === 'error' && !/favicon|status of 404/.test(m.text()) && consoleErrors.push(m.text()))

  const requests = []
  const overrides = {}
  // Hold back, fail, or replace fileText answers per file (same gate pattern as sidebar.mjs).
  const fileTextHooks = new Map() // file -> { wait?, open?, fail?, replace?, asked: boolean }
  const gateFileText = (file) => {
    let open
    const entry = { asked: false, wait: new Promise((r) => (open = r)) }
    const release = () => {
      if (fileTextHooks.get(file) === entry) fileTextHooks.delete(file)
      open()
    }
    entry.open = release
    fileTextHooks.set(file, entry)
    return release
  }
  const failFileText = (file, message) => {
    fileTextHooks.set(file, { asked: false, fail: message })
  }
  const replaceFileText = (file, fn) => {
    fileTextHooks.set(file, { asked: false, replace: fn })
  }
  const clearFileTextHooks = () => {
    for (const h of fileTextHooks.values()) h.open?.()
    fileTextHooks.clear()
  }
  await page.exposeFunction('__orcaRequest', async (name, input) => {
    requests.push({ name, input })
    try {
      if (name === 'git' && input?.op === 'fileText') {
        const hook = fileTextHooks.get(input.args?.file)
        if (hook) {
          hook.asked = true
          if (hook.wait) await hook.wait
          if (hook.fail) throw Object.assign(new Error(hook.fail), { code: 'action_failed' })
          if (hook.replace) {
            const out = await hook.replace(input, () => handlers[name](input))
            if (out !== undefined) return { out }
          }
        }
      }
      if (overrides[name]) {
        const res = await overrides[name](input, () => handlers[name](input))
        if (res !== undefined) return { out: res }
      }
      return { out: await handlers[name](input) }
    } catch (e) {
      return { error: e.message, code: e.code }
    }
  })

  await page.evaluateOnNewDocument((repoPath) => {
    document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'))
    window.orca = Object.freeze({
      api: { major: 1, minor: 3 },
      locale: 'en',
      plugin: {
        request: async (name, input) => {
          const reply = window.__orcaRequest(name, input ?? null)
          if (name === 'git' && ['pipelines', 'pipelineJobs'].includes(input.op)) window.pipeReads?.push(reply)
          const r = await reply
          if (r.error) throw Object.assign(new Error(r.error), { code: r.code || 'action_failed' })
          return r.out
        }
      },
      document: { get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: JSON.stringify((await window.__orcaRequest('test.sign', { repo: repoPath })).out) } }), onDidChange() {} },
      host: { has: () => false, call: async () => ({}) },
      on: () => ({ dispose() {} })
    })
  }, REPO)

  await page.setRequestInterception(true)
  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
  page.on('request', (req) => {
    const u = new URL(req.url())
    if (u.hostname !== 'gitx.test') return req.respond({ status: 404, body: '' })
    const f = path.join(PLUGIN, 'panel', u.pathname.replace(/^\//, ''))
    try {
      req.respond({ status: 200, contentType: TYPES[path.extname(f)] || 'text/plain', body: readFileSync(f) })
    } catch {
      req.respond({ status: 404, body: '' })
    }
  })

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  async function until(fn, label, ms = 8000) {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try {
        const v = await fn()
        if (v) return v
      } catch {}
      await sleep(80)
    }
    throw new Error(`timed out: ${label}`)
  }

  const clickText = (sel, text) =>
    until(
      () =>
        page.evaluate(
          (sel, text) => {
            const el = [...document.querySelectorAll(sel)].find((e) => e.textContent.trim().includes(text) && !e.disabled)
            if (!el) return false
            el.click()
            return true
          },
          sel,
          text
        ),
      `click "${text}" in ${sel}`
    )

  const openTab = async (label) => {
    const alreadyActive = await page.evaluate(
      (text) => [...document.querySelectorAll('.tab')].some((e) => e.textContent.trim().includes(text) && e.classList.contains('active')),
      label
    )
    if (alreadyActive) return
    await clickText('.tab', label)
    await until(() => page.evaluate(() => !document.querySelector('#main')?.classList.contains('stale') && !document.querySelector('#main .skeleton-list')), `tab ${label} ready`)
  }

  await page.goto('http://gitx.test/graph.html', { waitUntil: 'domcontentloaded' })
  await until(() => page.$('.tab'), 'tabs loaded')

  // Helper to read Unified or Split parsed lines per file from the DOM.
  async function readClassicDiff(mode) {
    return page.evaluate((m) => {
      const body = document.querySelector('.dv > div:nth-child(2)')
      if (!body) return []
      const out = []
      let cur = null
      for (const el of body.children) {
        if (el.classList.contains('dv-file')) {
          const p = el.querySelector('.dv-path')?.textContent.trim() || ''
          cur = { path: p, del: [], add: [], hunks: [] }
          out.push(cur)
        } else if (cur && el.classList.contains('dv-hunk')) {
          const r = el.querySelector('.dv-range')?.textContent.trim() || ''
          cur.hunks.push(r)
        } else if (cur && m === 'unified' && el.classList.contains('l')) {
          const ns = el.querySelectorAll('.n')
          if (el.classList.contains('del')) cur.del.push(Number(ns[0].textContent))
          else if (el.classList.contains('add')) cur.add.push(Number(ns[1].textContent))
        } else if (cur && m === 'split' && el.classList.contains('ds')) {
          const [left, right] = el.querySelectorAll('.ds-side')
          if (left?.classList.contains('del')) cur.del.push(Number(left.querySelector('.n').textContent))
          if (right?.classList.contains('add')) cur.add.push(Number(right.querySelector('.n').textContent))
        }
      }
      return out
    }, mode)
  }

  // ---- Baseline checks (unchanged across all later tasks) ----
  await openTab('Stash')
  await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Primary stash'))), 'primary stash listed')
  await clickText('.changes-list .item', 'Primary stash')
  await until(() => page.$('.dv .dv-file'), 'stash diff rendered')

  await clickText('.dv-bar .segmented button', 'Unified')
  await until(() => page.$('.dv .l'), 'unified lines rendered')
  const unified = await readClassicDiff('unified')
  check(
    unified.length === PRIMARY_BASELINE.length &&
      PRIMARY_BASELINE.every((exp, i) => {
        const got = unified[i]
        return got && got.path === exp.path && eq(got.del, exp.del) && eq(got.add, exp.add) && eq(got.hunks, exp.hunks)
      }),
    'baseline: stash diff in Unified matches expected files, line numbers, and hunk headers',
    JSON.stringify(unified)
  )

  await clickText('.dv-bar .segmented button', 'Split')
  await until(() => page.$('.dv .ds'), 'split lines rendered')
  const split = await readClassicDiff('split')
  check(
    split.length === PRIMARY_BASELINE.length &&
      PRIMARY_BASELINE.every((exp, i) => {
        const got = split[i]
        return got && got.path === exp.path && eq(got.del, exp.del) && eq(got.add, exp.add) && eq(got.hunks, exp.hunks)
      }),
    'baseline: stash diff in Split matches expected files, line numbers, and hunk headers',
    JSON.stringify(split)
  )

  const classicFileTextReqs = requests.filter((r) => r.input?.op === 'fileText' || r.name === 'reviews.fileText')
  check(classicFileTextReqs.length === 0, '2.1: no fileText request sent in Unified or Split', JSON.stringify(classicFileTextReqs))

  await openTab('Commit')
  await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('work.txt'))), 'work.txt in Changes')
  await clickText('.changes-list .item', 'work.txt')
  await until(() => page.$('.dv .dv-hunk'), 'work.txt diff rendered')
  // a status refresh can load the diff again, showing placeholders for a moment: read the buttons once they are there
  const readHunkButtons = () => page.$$eval('.dv .dv-hunk .hunk-btn', (bs) => bs.map((b) => b.textContent.trim()))
  const hunkButtons = await until(async () => {
    const bs = await readHunkButtons()
    return bs.length ? bs : null
  }, 'work.txt hunk buttons').catch(() => readHunkButtons())
  check(eq(hunkButtons, ['Discard', 'Stage']), 'baseline: unstaged file in Changes tab has per-hunk buttons', JSON.stringify(hunkButtons))

  // ---- Task 2.1: Compare button, remembered mode, narrow fallback ----
  await openTab('Stash')
  await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Primary stash'))), 'primary stash listed again')
  await clickText('.changes-list .item', 'Primary stash')
  await until(() => page.$('.dv .dv-bar .segmented button'), 'stash diff bar rendered')

  const modeButtons = await page.$$eval('.dv-bar .segmented button', (bs) =>
    bs.filter((b) => getComputedStyle(b).display !== 'none' && !b.hidden).map((b) => b.textContent.trim())
  )
  check(eq(modeButtons, ['Unified', 'Split', 'Compare']), '2.1: mode buttons appear in order Unified, Split, Compare', JSON.stringify(modeButtons))

  if (modeButtons.includes('Compare')) {
    await clickText('.dv-bar .segmented button', 'Compare')
    await until(() => page.$('.dv.cmp'), 'Compare mode sets .cmp on root')
    const hasCmpAfterClick = await page.$eval('.dv', (el) => el.classList.contains('cmp'))
    check(hasCmpAfterClick, '2.1: clicking Compare gives root the class cmp')

    // Reload and reopen stash diff: Compare stays on
    await page.reload({ waitUntil: 'domcontentloaded' })
    await until(() => page.$('.tab'), 'tabs loaded after reload')
    await openTab('Stash')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Primary stash'))), 'primary stash after reload')
    await clickText('.changes-list .item', 'Primary stash')
    await until(() => page.$('.dv'), 'stash diff after reload')
    await sleep(150)
    const stashCmpAfterReload = await page.$eval('.dv', (el) => el.classList.contains('cmp'))
    check(stashCmpAfterReload, '2.1: Compare stays active after reload on stash diff')

    // Open unstaged file from Changes tab: Compare is also on
    await openTab('Commit')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('work.txt'))), 'work.txt after reload')
    await clickText('.changes-list .item', 'work.txt')
    await until(() => page.$('.dv'), 'work.txt diff after reload')
    await sleep(150)
    const changesCmpAfterReload = await page.$eval('.dv', (el) => el.classList.contains('cmp'))
    check(changesCmpAfterReload, '2.1: Compare stays active after reload for unstaged file in Changes tab')

    // Back to Primary stash (which has the 300-char line in dir/wide.txt) and resize host to 700 px
    await openTab('Stash')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Primary stash'))), 'primary stash for narrow check')
    await clickText('.changes-list .item', 'Primary stash')
    await until(() => page.$('.dv.cmp'), 'stash in Compare before narrow check')

    const chromeOverhead = await page.evaluate(() => {
      const host = document.querySelector('.dv').parentElement
      return window.innerWidth - host.clientWidth
    })
    await page.setViewport({ width: 700 + chromeOverhead, height: 950 })
    await until(() => page.$eval('.dv', (el) => !el.classList.contains('cmp') && !!el.querySelector('.l')), 'narrow fallback to Unified')

    const narrowState = await page.evaluate(async () => {
      const dv = document.querySelector('.dv')
      const host = dv.parentElement
      const frames = []
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => requestAnimationFrame(r))
        frames.push(dv.className)
      }
      const visibleBtns = [...dv.querySelectorAll('.dv-bar .segmented button')]
        .filter((b) => getComputedStyle(b).display !== 'none' && !b.hidden)
        .map((b) => ({ text: b.textContent.trim(), on: b.classList.contains('on') }))
      return {
        hostWidth: host.clientWidth,
        rootScrollWidth: dv.scrollWidth,
        hasCmp: dv.classList.contains('cmp'),
        hasUnifiedLines: !!dv.querySelector('.l'),
        visibleBtns,
        frames
      }
    })
    check(
      narrowState.hostWidth <= 705 &&
        narrowState.rootScrollWidth > 720 &&
        !narrowState.hasCmp &&
        narrowState.hasUnifiedLines &&
        !narrowState.visibleBtns.some((b) => b.text === 'Compare') &&
        narrowState.visibleBtns.some((b) => b.text === 'Unified' && b.on) &&
        narrowState.frames.every((c) => c === narrowState.frames[0]),
      '2.1: at 700 px host with 300-char line, Compare button hides, Unified renders, and class is stable across 5 frames',
      JSON.stringify(narrowState)
    )

    // Narrow host (< 720 px) with Compare remembered: freshly opening a stash still draws Unified
    await page.setViewport({ width: 700 + chromeOverhead, height: 950 })
    await page.$eval('.dv', (el) => (el.dataset.prev = '1'))
    await clickText('.changes-list .item', 'Primary stash')
    await until(() => page.$('.dv:not([data-prev]) .l'), 'narrow fresh open renders Unified with Compare remembered')
    const narrowFreshOpen = await page.evaluate(() => ({
      hasCmp: !!document.querySelector('.dv.cmp'),
      hasUnifiedLines: !!document.querySelector('.dv .l')
    }))
    check(
      !narrowFreshOpen.hasCmp && narrowFreshOpen.hasUnifiedLines,
      '2.1: freshly opening a stash at narrow host (<720 px) with Compare remembered draws Unified',
      JSON.stringify(narrowFreshOpen)
    )

    // Widen host to 1000 px: Compare returns without a click
    await page.setViewport({ width: 1000 + chromeOverhead, height: 950 })
    await until(() => page.$('.dv.cmp'), 'Compare returns at 1000 px without a click')
    const wideState = await page.evaluate(() => {
      const dv = document.querySelector('.dv')
      const visibleBtns = [...dv.querySelectorAll('.dv-bar .segmented button')]
        .filter((b) => getComputedStyle(b).display !== 'none' && !b.hidden)
        .map((b) => ({ text: b.textContent.trim(), on: b.classList.contains('on') }))
      return {
        hostWidth: dv.parentElement.clientWidth,
        hasCmp: dv.classList.contains('cmp'),
        visibleBtns
      }
    })
    check(
      wideState.hostWidth >= 990 &&
        wideState.hasCmp &&
        wideState.visibleBtns.some((b) => b.text === 'Compare' && b.on),
      '2.1: at 1000 px host, Compare is drawn again without a click',
      JSON.stringify(wideState)
    )
    await page.setViewport({ width: 1680, height: 950 })
  }

  // ---- Task 2.2: The file list, keyboard nav, resize grip, keep on reload, zero-file patch ----
  await until(() => page.$('.dv.cmp'), 'stash still in Compare')
  const listExists = await page.$('.dv.cmp .cmp-list[role="listbox"]')
  check(!!listExists, '2.2: multi-file stash in Compare renders .cmp-list[role="listbox"]')

  if (listExists) {
    const rowsInfo = await page.$$eval('.cmp-list .cmp-file[role="option"]', (rows) =>
      rows.map((r) => ({
        name: r.querySelector('.cmp-name')?.textContent.trim() || '',
        dir: r.querySelector('.cmp-dir.dim')?.textContent.trim() || '',
        kind: r.querySelector('.pill')?.textContent.trim() || '',
        add: r.querySelector('.dv-count .a')?.textContent.trim() || '',
        del: r.querySelector('.dv-count .d')?.textContent.trim() || '',
        selected: r.getAttribute('aria-selected')
      }))
    )
    const expRows = PRIMARY_BASELINE.map((f, i) => ({
      name: f.name,
      dir: f.dir,
      kind: f.kind === 'changed' ? '' : f.kind,
      add: `+${f.add.length}`,
      del: `−${f.del.length}`,
      selected: i === 0 ? 'true' : 'false'
    }))
    check(eq(rowsInfo, expRows), '2.2: file list shows 5 files in order with name, dimmed folder, kind, counts, and first selected', JSON.stringify(rowsInfo))

    // Verify kinds for new, deleted, pure renamed, and renamed with changes
    const kindsPatch = [
      'diff --git a/added.txt b/added.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/added.txt',
      '@@ -0,0 +1,2 @@',
      '+n1',
      '+n2',
      'diff --git a/gone.txt b/gone.txt',
      'deleted file mode 100644',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-d1',
      '-d2',
      'diff --git a/old_pure.txt b/new_pure.txt',
      'similarity index 100%',
      'rename from old_pure.txt',
      'rename to new_pure.txt',
      'diff --git a/old_mod.txt b/sub/new_mod.txt',
      'similarity index 75%',
      'rename from old_mod.txt',
      'rename to sub/new_mod.txt',
      '--- a/old_mod.txt',
      '+++ b/sub/new_mod.txt',
      '@@ -1,2 +1,2 @@',
      ' same',
      '-old',
      '+new',
      ''
    ].join('\n')
    overrides.git = async (input, next) => {
      if (input?.op === 'stashShow') return kindsPatch
      return next()
    }
    await clickText('.changes-list .item', 'Primary stash')
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 4), 'kinds patch rendered')
    const kindBadges = await page.$$eval('.cmp-file', (rows) =>
      rows.map((r) => ({
        name: r.querySelector('.cmp-name')?.textContent.trim() || '',
        dir: r.querySelector('.cmp-dir.dim')?.textContent.trim() || '',
        kind: r.querySelector('.pill')?.textContent.trim() || ''
      }))
    )
    check(
      eq(kindBadges, [
        { name: 'added.txt', dir: '', kind: 'new' },
        { name: 'gone.txt', dir: '', kind: 'deleted' },
        { name: 'new_pure.txt', dir: '', kind: 'renamed' },
        { name: 'new_mod.txt', dir: 'sub/', kind: 'renamed' }
      ]),
      '2.2: file list marks new, deleted, pure renamed, and renamed with changes',
      JSON.stringify(kindBadges)
    )
    delete overrides.git

    // Reopen Primary stash
    await clickText('.changes-list .item', 'Primary stash')
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 5), 'primary stash 5 rows restored')

    // Click third row (dir/wide.txt) and verify aria-activedescendant tracks selection
    const initActiveDesc = await page.evaluate(() => {
      const list = document.querySelector('.cmp-list')
      const sel = list?.querySelector('.cmp-file[aria-selected="true"]')
      return { ad: list?.getAttribute('aria-activedescendant') || '', id: sel?.id || '' }
    })
    await page.$$eval('.cmp-file', (rows) => rows[2].click())
    await until(() => page.$('.cmp-panes .cmp-line.add'), 'wide.txt loaded')
    await sleep(50)
    const afterClickThird = await page.evaluate(() => {
      const list = document.querySelector('.cmp-list')
      const rows = [...document.querySelectorAll('.cmp-file')]
      const panes = document.querySelector('.cmp-panes')
      const pr = panes?.getBoundingClientRect()
      const firstChange = panes?.querySelector('.add, .del')
      const cr = firstChange?.getBoundingClientRect()
      return {
        selectedIndices: rows.map((r, i) => (r.getAttribute('aria-selected') === 'true' ? i : -1)).filter((i) => i >= 0),
        hasWideToken: !!panes?.textContent.includes('new_token'),
        changeVisible: !!(pr && cr && cr.top >= pr.top - 2 && cr.bottom <= pr.bottom + 2),
        ad: list?.getAttribute('aria-activedescendant') || '',
        selId: rows[2]?.id || ''
      }
    })
    check(
      eq(afterClickThird.selectedIndices, [2]) && afterClickThird.hasWideToken && afterClickThird.changeVisible,
      '2.2: clicking 3rd file selects only it and panes start at its first change',
      JSON.stringify(afterClickThird)
    )

    // Keyboard navigation in .cmp-list: ArrowDown / ArrowUp move, keep row in view, update aria-activedescendant, stop at ends without request
    await page.$eval('.cmp-list', (el) => el.focus())
    await page.keyboard.press('ArrowDown')
    const afterKeyDownAd = await page.evaluate(() => {
      const list = document.querySelector('.cmp-list')
      const sel = list?.querySelector('.cmp-file[aria-selected="true"]')
      return { ad: list?.getAttribute('aria-activedescendant') || '', id: sel?.id || '' }
    })
    await page.keyboard.press('ArrowDown')
    await sleep(80)
    const atEndIdx = await page.$$eval('.cmp-file', (rs) => rs.findIndex((r) => r.getAttribute('aria-selected') === 'true'))
    const reqAtEndBefore = requests.length
    await page.keyboard.press('ArrowDown') // at end: must stay at index 4 without a request
    await sleep(50)
    const reqAtEndDelta = requests.length - reqAtEndBefore
    const afterPastEndIdx = await page.$$eval('.cmp-file', (rs) => rs.findIndex((r) => r.getAttribute('aria-selected') === 'true'))
    for (let k = 0; k < 4; k++) await page.keyboard.press('ArrowUp') // back to 0
    await sleep(80)
    const reqAtStartBefore = requests.length
    await page.keyboard.press('ArrowUp') // one extra at top: must stay at 0 without a request
    await sleep(50)
    const reqAtStartDelta = requests.length - reqAtStartBefore
    const atStartIdx = await page.$$eval('.cmp-file', (rs) => rs.findIndex((r) => r.getAttribute('aria-selected') === 'true'))
    const afterKeyUpAd = await page.evaluate(() => {
      const list = document.querySelector('.cmp-list')
      const sel = list?.querySelector('.cmp-file[aria-selected="true"]')
      return { ad: list?.getAttribute('aria-activedescendant') || '', id: sel?.id || '' }
    })
    check(
      !!initActiveDesc.id &&
        initActiveDesc.ad === initActiveDesc.id &&
        !!afterClickThird.selId &&
        afterClickThird.ad === afterClickThird.selId &&
        !!afterKeyDownAd.id &&
        afterKeyDownAd.ad === afterKeyDownAd.id &&
        !!afterKeyUpAd.id &&
        afterKeyUpAd.ad === afterKeyUpAd.id,
      '2.2: .cmp-list aria-activedescendant matches selected row id on open, click, ArrowDown, and ArrowUp',
      JSON.stringify({ initActiveDesc, clickAd: { ad: afterClickThird.ad, id: afterClickThird.selId }, afterKeyDownAd, afterKeyUpAd })
    )
    // Check selected row stays in view when list is short
    await page.$eval('.cmp-list', (el) => (el.style.maxHeight = '70px'))
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    const inViewAfterDown = await page.evaluate(() => {
      const list = document.querySelector('.cmp-list')
      const sel = list.querySelector('.cmp-file[aria-selected="true"]')
      const lr = list.getBoundingClientRect()
      const sr = sel.getBoundingClientRect()
      list.style.maxHeight = ''
      return sr.top >= lr.top - 1 && sr.bottom <= lr.bottom + 1
    })
    check(
      atEndIdx === 4 && afterPastEndIdx === 4 && atStartIdx === 0 && reqAtEndDelta === 0 && reqAtStartDelta === 0 && inViewAfterDown,
      '2.2: ArrowDown/ArrowUp move selection, keep row in view, and stop at ends without requests',
      JSON.stringify({ atEndIdx, afterPastEndIdx, atStartIdx, reqAtEndDelta, reqAtStartDelta, inViewAfterDown })
    )

    // Opening another stash with the same subject selects its first file even when the previously selected path (b.txt) exists in both
    const preDupPath = await page.$$eval('.cmp-file', (rows) => {
      rows[1].click()
      return rows[1].dataset.path || ''
    })
    await sleep(50)
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[1]?.click()
    })
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 2), 'second same-subject stash opened')
    await until(() => page.$('.cmp-panes .cmp-line.add'), 'second same-subject stash first file loaded')
    const dupState = await page.evaluate(() => {
      const rs = [...document.querySelectorAll('.cmp-file')]
      const idx = rs.findIndex((r) => r.getAttribute('aria-selected') === 'true')
      return {
        idx,
        path: rs[idx]?.dataset.path || '',
        hasFirstFileText: !!document.querySelector('.cmp-panes')?.textContent.includes('dup change')
      }
    })
    check(
      preDupPath === 'b.txt' && dupState.idx === 0 && dupState.path === 'a.txt' && dupState.hasFirstFileText,
      '2.2: opening another stash with the same subject resets selection from shared b.txt to first file a.txt',
      JSON.stringify({ preDupPath, dupState })
    )

    // Back to Primary stash (5 files) for grip drag checks
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[0]?.click()
    })
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 5), 'primary stash reopened for drag')

    const dragGripToListWidth = async (targetWidth) => {
      const geom = await page.evaluate(() => {
        const list = document.querySelector('.cmp-list')
        const grip = document.querySelector('.cmp-grip')
        const lr = list.getBoundingClientRect()
        const gr = grip.getBoundingClientRect()
        return { listLeft: lr.left, gripX: gr.left + gr.width / 2, gripY: gr.top + gr.height / 2 }
      })
      const targetX = geom.listLeft + targetWidth
      await page.mouse.move(geom.gripX, geom.gripY)
      await page.mouse.down()
      await page.mouse.move(targetX, geom.gripY, { steps: 6 })
      await page.mouse.up()
      await sleep(50)
      return page.$eval('.cmp-list', (el) => Math.round(el.getBoundingClientRect().width))
    }

    const w400 = await dragGripToListWidth(400)
    // Reopen Primary stash and verify persisted width
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[0]?.click()
    })
    await until(() => page.$('.cmp-list'), 'list reopened after drag')
    await sleep(80)
    const w400Reopen = await page.$eval('.cmp-list', (el) => Math.round(el.getBoundingClientRect().width))
    const wMin = await dragGripToListWidth(50)
    const diffAreaW = await page.$eval('.dv.cmp', (el) => Math.round(el.getBoundingClientRect().width))
    const wMax = await dragGripToListWidth(900)
    // Keyboard resize on grip
    await page.$eval('.cmp-grip', (el) => el.focus())
    await page.keyboard.press('ArrowLeft')
    const wAfterKey = await page.$eval('.cmp-list', (el) => Math.round(el.getBoundingClientRect().width))
    // Reset to comfortable width
    await dragGripToListWidth(260)
    check(
      Math.abs(w400 - 400) <= 2 &&
        Math.abs(w400Reopen - 400) <= 2 &&
        wMin === 160 &&
        Math.abs(wMax - Math.floor(diffAreaW / 2)) <= 2 &&
        wAfterKey < wMax,
      '2.2: dragging grip sets 400 px (persisted), clamps at 160 px and half diff area, and supports keyboard resize',
      JSON.stringify({ w400, w400Reopen, wMin, wMax, diffAreaW, wAfterKey })
    )

    // Non-blank diff that parses to 0 files: draws in Compare what Unified draws, no list and no panes
    const zeroFilePatch = 'diff --git a/noop.txt b/noop.txt\nindex 1111111..1111111 100644\n'
    overrides.git = async (input, next) => {
      if (input?.op === 'stashShow') return zeroFilePatch
      return next()
    }
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[0]?.click()
    })
    await until(() => page.$('.dv .dv-bar'), 'zero-file diff rendered')
    await sleep(80)
    const zeroCmp = await page.evaluate(() => ({
      hasList: !!document.querySelector('.cmp-list'),
      hasGrip: !!document.querySelector('.cmp-grip'),
      hasPanes: !!document.querySelector('.cmp-panes'),
      bodyHtml: document.querySelector('.dv > div:nth-child(2)')?.innerHTML || ''
    }))
    await clickText('.dv-bar .segmented button', 'Unified')
    await sleep(50)
    const zeroUniHtml = await page.evaluate(() => document.querySelector('.dv > div:nth-child(2)')?.innerHTML || '')
    await clickText('.dv-bar .segmented button', 'Compare')
    delete overrides.git
    check(
      !zeroCmp.hasList && !zeroCmp.hasGrip && !zeroCmp.hasPanes && zeroCmp.bodyHtml === zeroUniHtml,
      '2.2: non-blank diff parsing to no file draws same body as Unified with no list and no panes',
      JSON.stringify({ zeroCmp, zeroUniHtml })
    )

    // Changes tab: one-file diff shows no list
    await openTab('Commit')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('work.txt'))), 'work.txt in Commit tab')
    await clickText('.changes-list .item', 'work.txt')
    await until(() => page.$('.dv.cmp'), 'work.txt opened in Compare')
    const oneFileList = await page.evaluate(() => ({
      hasList: !!document.querySelector('.cmp-list'),
      hasGrip: !!document.querySelector('.cmp-grip'),
      hasPanes: !!document.querySelector('.cmp-panes')
    }))
    check(!oneFileList.hasList && !oneFileList.hasGrip && oneFileList.hasPanes, '2.2: one-file diff in Changes tab shows no file list', JSON.stringify(oneFileList))

    // Changes tab: harness returns two-file patch; verify ArrowDown in .cmp-list does NOT move .changes-list behind it,
    // and verify keep preserves selection across showDiff reload (both kept and fallback to first).
    const twoFilePatchA = [
      'diff --git a/keep1.txt b/keep1.txt',
      '--- a/keep1.txt',
      '+++ b/keep1.txt',
      '@@ -1,2 +1,2 @@',
      ' one',
      '-old1',
      '+new1',
      'diff --git a/keep2.txt b/keep2.txt',
      '--- a/keep2.txt',
      '+++ b/keep2.txt',
      '@@ -1,2 +1,2 @@',
      ' two',
      '-old2',
      '+new2',
      ''
    ].join('\n')
    const twoFilePatchB = [
      'diff --git a/keep1.txt b/keep1.txt',
      '--- a/keep1.txt',
      '+++ b/keep1.txt',
      '@@ -1,2 +1,2 @@',
      ' one',
      '-old1',
      '+new1',
      'diff --git a/keep3.txt b/keep3.txt',
      '--- a/keep3.txt',
      '+++ b/keep3.txt',
      '@@ -1,2 +1,2 @@',
      ' three',
      '-old3',
      '+new3',
      ''
    ].join('\n')
    let activePatch = twoFilePatchA
    overrides.git = async (input, next) => {
      if (input?.op === 'diff') return activePatch
      if (input?.op === 'applyPatch') return { ok: true }
      return next()
    }
    await clickText('.changes-list .item', 'work.txt')
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 2), 'two-file patch opened in Compare')

    // ArrowDown in .cmp-list must not move .changes-list selection from work.txt to work2.txt
    await page.$eval('.cmp-list', (el) => el.focus())
    await page.keyboard.press('ArrowDown')
    await sleep(60)
    const afterListArrow = await page.evaluate(() => ({
      cmpSel: document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path || '',
      behindSel: document.querySelector('.changes-list .item.sel')?.dataset.path || ''
    }))
    check(
      afterListArrow.cmpSel === 'keep2.txt' && afterListArrow.behindSel === 'work.txt',
      '2.2: ArrowDown in .cmp-list selects keep2.txt without moving the Changes list behind it',
      JSON.stringify(afterListArrow)
    )

    // Switch to Unified, click Stage (reload with keep2.txt still present), switch back to Compare
    await clickText('.dv-bar .segmented button', 'Unified')
    await until(() => page.$('.dv .hunk-btn'), 'hunk buttons visible in Unified')
    await clickText('.dv .hunk-btn', 'Stage')
    await sleep(150)
    await clickText('.dv-bar .segmented button', 'Compare')
    await until(() => page.$('.cmp-list'), 'returned to Compare after Stage reload #1')
    await until(() => page.$eval('.cmp-file[aria-selected="true"]', (el) => el.dataset.path).then((x) => x === 'keep2.txt'), 'keep2.txt selected').catch(() => {})
    const keptSel = await page.$eval('.cmp-file[aria-selected="true"]', (el) => el.dataset.path)
    check(keptSel === 'keep2.txt', '2.2: keep retains selected second file across showDiff reload when still present', keptSel)

    // Switch to Unified, change reload patch so keep2.txt is gone, click Stage, switch back to Compare
    activePatch = twoFilePatchB
    await clickText('.dv-bar .segmented button', 'Unified')
    await until(() => page.$('.dv .hunk-btn'), 'hunk buttons visible before reload #2')
    await clickText('.dv .hunk-btn', 'Stage')
    await sleep(150)
    await clickText('.dv-bar .segmented button', 'Compare')
    await until(() => page.$('.cmp-list'), 'returned to Compare after Stage reload #2')
    await until(() => page.$eval('.cmp-file[aria-selected="true"]', (el) => el.dataset.path).then((x) => x === 'keep1.txt'), 'keep1.txt selected').catch(() => {}) // the reload may still be on its way
    const fallbackSel = await page.$eval('.cmp-file[aria-selected="true"]', (el) => el.dataset.path)
    delete overrides.git
    check(fallbackSel === 'keep1.txt', '2.2: keep selects first file when previously selected file is absent after reload', fallbackSel)

    // ---- Task 2.3: Two level panes (drawPanes), scroll sync, hbar, word marks, special files, read-only ----
    // 1. Unstaged file in Changes tab: no hunk buttons in Compare, back in Unified
    await clickText('.changes-list .item', 'work.txt')
    await until(() => page.$('.dv.cmp .cmp-panes'), 'work.txt opened in Compare for 2.3')
    const cmpHunkBtns = await page.$$eval('.dv .hunk-btn', (bs) => bs.length)
    await clickText('.dv-bar .segmented button', 'Unified')
    await until(() => page.$('.dv .hunk-btn'), 'hunk buttons back in Unified')
    const uniHunkBtns = await page.$$eval('.dv .hunk-btn', (bs) => bs.map((b) => b.textContent.trim()))
    await clickText('.dv-bar .segmented button', 'Compare')
    await until(() => page.$('.dv.cmp'), 'back to Compare')
    check(
      cmpHunkBtns === 0 && eq(uniHunkBtns, ['Discard', 'Stage']),
      '2.3: no per-hunk buttons in Compare, restored in Unified',
      JSON.stringify({ cmpHunkBtns, uniHunkBtns })
    )

    // ArrowDown in focused .cmp-panes in Changes tab must scroll the panes, NOT switch the Changes list selection
    await until(() => page.$('.cmp-panes .cmp-line'), 'work.txt lines rendered for pane scroll')
    await sleep(80)
    await page.evaluate(() => {
      const panes = document.querySelector('.cmp-panes')
      if (panes) {
        panes.scrollTop = 0
        panes.focus()
      }
    })
    const beforePaneArrow = await page.evaluate(() => {
      const panes = document.querySelector('.cmp-panes')
      return {
        behindSel: document.querySelector('.changes-list .item.sel')?.dataset.path || '',
        scrollTop: panes?.scrollTop ?? -1,
        scrollable: !!panes && panes.scrollHeight > panes.clientHeight
      }
    })
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await sleep(120)
    const afterPaneArrow = await page.evaluate(() => ({
      behindSel: document.querySelector('.changes-list .item.sel')?.dataset.path || '',
      scrollTop: document.querySelector('.cmp-panes')?.scrollTop ?? -1
    }))
    check(
      beforePaneArrow.behindSel === 'work.txt' &&
        beforePaneArrow.scrollable &&
        afterPaneArrow.behindSel === 'work.txt' &&
        afterPaneArrow.scrollTop > beforePaneArrow.scrollTop,
      '2.3: ArrowDown in focused .cmp-panes scrolls panes without switching Changes list selection',
      JSON.stringify({ beforePaneArrow, afterPaneArrow })
    )

    // Meta+ArrowDown in focused .cmp-panes must also not switch the Changes list selection
    await page.$eval('.cmp-panes', (el) => el.focus())
    await page.keyboard.down('Meta')
    try {
      await page.keyboard.press('ArrowDown')
    } finally {
      await page.keyboard.up('Meta')
    }
    await sleep(80)
    const afterPaneMetaArrow = await page.$eval('.changes-list .item.sel', (el) => el.dataset.path || '')
    check(
      afterPaneMetaArrow === 'work.txt',
      '2.3: Meta+ArrowDown in focused .cmp-panes keeps Changes list selection on work.txt',
      afterPaneMetaArrow
    )

    // 2. Primary stash: parity with Split baseline for every file, a.txt level, b.txt fill rows, word marks, sideways scroll + sticky .n
    await openTab('Stash')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Primary stash'))), 'stash tab for 2.3')
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[0]?.click()
    })
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 5), 'primary stash 5 files for 2.3')

    const cmpBaselineGot = []
    for (let i = 0; i < PRIMARY_BASELINE.length; i++) {
      await page.$$eval('.cmp-file', (rs, idx) => rs[idx].click(), i)
      await until(
        () =>
          page.evaluate(
            (expPath) =>
              document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === expPath &&
              !!document.querySelector('.cmp-block .cmp-side.old'),
            PRIMARY_BASELINE[i].path
          ),
        `cmp-block rendered for file ${i}`
      )
      const nums = await page.evaluate(() => ({
        path: document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path || '',
        del: [...document.querySelectorAll('.cmp-side.old .cmp-line.del')].map((el) => Number(el.dataset.n)),
        add: [...document.querySelectorAll('.cmp-side.new .cmp-line.add')].map((el) => Number(el.dataset.n))
      }))
      cmpBaselineGot.push(nums)
    }
    check(
      PRIMARY_BASELINE.every((exp, i) => {
        const got = cmpBaselineGot[i]
        return got && got.path === exp.path && eq(got.del, exp.del) && eq(got.add, exp.add)
      }),
      '2.3: Compare data-n marked add/del matches Split baseline for every file',
      JSON.stringify(cmpBaselineGot)
    )

    // a.txt: old line 3 and new line 3 at same top offset, and word mark on both sides
    await page.$$eval('.cmp-file', (rs) => rs[0].click())
    await until(() => page.$('.cmp-side.old .cmp-line.del[data-n="3"]'), 'a.txt line 3 rendered')
    const aCheck = await page.evaluate(() => {
      const l3 = document.querySelector('.cmp-side.old .cmp-line.del[data-n="3"]')
      const r3 = document.querySelector('.cmp-side.new .cmp-line.add[data-n="3"]')
      return {
        topDiff: l3 && r3 ? Math.abs(l3.getBoundingClientRect().top - r3.getBoundingClientRect().top) : 999,
        leftMarks: [...(l3?.querySelectorAll('mark') || [])].map((m) => m.textContent),
        rightMarks: [...(r3?.querySelectorAll('mark') || [])].map((m) => m.textContent)
      }
    })
    check(
      aCheck.topDiff <= 0.5 && aCheck.leftMarks.length > 0 && aCheck.rightMarks.length > 0,
      '2.3: a.txt old line 3 and new line 3 are level with changed-word marks on both sides',
      JSON.stringify(aCheck)
    )

    // b.txt: 1 del + 3 fill on left beside 4 add on right, and lines after are level again
    await page.$$eval('.cmp-file', (rs) => rs[1].click())
    await until(() => page.$('.cmp-side.new .cmp-line.add[data-n="6"]'), 'b.txt rendered')
    const bCheck = await page.evaluate(() => {
      const delCount = document.querySelectorAll('.cmp-side.old .cmp-line.del').length
      const fillCount = document.querySelectorAll('.cmp-side.old .cmp-line.fill').length
      const addCount = document.querySelectorAll('.cmp-side.new .cmp-line.add').length
      const oldAfter = document.querySelector('.cmp-side.old .cmp-line[data-n="4"]')
      const newAfter = document.querySelector('.cmp-side.new .cmp-line[data-n="7"]')
      return {
        delCount,
        fillCount,
        addCount,
        afterTopDiff: oldAfter && newAfter ? Math.abs(oldAfter.getBoundingClientRect().top - newAfter.getBoundingClientRect().top) : 999
      }
    })
    check(
      bCheck.delCount === 1 && bCheck.fillCount === 3 && bCheck.addCount === 4 && bCheck.afterTopDiff <= 0.5,
      '2.3: b.txt has 1 del + 3 fill beside 4 add, and following lines are level',
      JSON.stringify(bCheck)
    )

    // dir/wide.txt: sideways scroll sync across columns and .cmp-hbar, sticky line numbers stay visible
    await page.$$eval('.cmp-file', (rs) => rs[2].click())
    await until(() => page.$('.cmp-side.old .cmp-line[data-n="2"]'), 'dir/wide.txt rendered')
    await sleep(60)
    const sideScrollCheck = await page.evaluate(async () => {
      const oldCol = document.querySelector('.cmp-side.old')
      const newCol = document.querySelector('.cmp-side.new')
      const hOld = document.querySelector('.cmp-hbar .cmp-hscroll.old')
      const hNew = document.querySelector('.cmp-hbar .cmp-hscroll.new')
      oldCol.scrollLeft = 200
      oldCol.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(r))
      const afterColScroll = {
        oldLeft: oldCol.scrollLeft,
        newLeft: newCol.scrollLeft,
        hOldLeft: hOld?.scrollLeft ?? -1,
        hNewLeft: hNew?.scrollLeft ?? -1
      }
      const oldN = oldCol.querySelector('.cmp-line[data-n="2"] .n')
      const newN = newCol.querySelector('.cmp-line[data-n="2"] .n')
      const ocR = oldCol.getBoundingClientRect()
      const ncR = newCol.getBoundingClientRect()
      const onR = oldN.getBoundingClientRect()
      const nnR = newN.getBoundingClientRect()
      const stickyVisible =
        onR.left >= ocR.left - 1 && onR.right <= ocR.right + 1 && nnR.left >= ncR.left - 1 && nnR.right <= ncR.right + 1
      // Scroll back via .cmp-hbar
      if (hNew) {
        hNew.scrollLeft = 80
        hNew.dispatchEvent(new Event('scroll'))
        await new Promise((r) => requestAnimationFrame(r))
      }
      return {
        afterColScroll,
        stickyVisible,
        afterHbarOld: oldCol.scrollLeft,
        afterHbarNew: newCol.scrollLeft
      }
    })
    check(
      sideScrollCheck.afterColScroll.oldLeft >= 190 &&
        Math.abs(sideScrollCheck.afterColScroll.newLeft - sideScrollCheck.afterColScroll.oldLeft) <= 1 &&
        Math.abs(sideScrollCheck.afterColScroll.hOldLeft - sideScrollCheck.afterColScroll.oldLeft) <= 1 &&
        sideScrollCheck.stickyVisible &&
        Math.abs(sideScrollCheck.afterHbarOld - 80) <= 1 &&
        Math.abs(sideScrollCheck.afterHbarNew - 80) <= 1,
      '2.3: sideways scroll syncs columns and .cmp-hbar in both directions while sticky line numbers stay visible',
      JSON.stringify(sideScrollCheck)
    )

    // 3. Remembered Compare eager-image check + Rich stash checks
    // Open Images stash (pic.png first, pic2.png second) with Compare remembered: only pic.png should be fetched, once per side (no duplicate from eager Unified draw, zero requests for unselected pic2.png)
    const imgReqsBeforeImages = requests.filter((r) => r.input?.op === 'fileImage').length
    // Split one real picture. The first part returns last, so completion order cannot be join order.
    let pieces, active = 0, peak = 0
    const indices = []
    let releasePart
    const firstPiece = new Promise((resolve) => { releasePart = resolve })
    overrides.git = async ({ op }, next) => {
      if (op !== 'fileImage' || pieces) return
      pieces = []
      const text = JSON.stringify(await next())
      const width = Math.ceil(text.length / 7)
      for (let i = 0; i < text.length; i += width) pieces.push(text.slice(i, i + width))
      return { __parts: { id: 'picture', count: pieces.length }, part: pieces[0] }
    }
    overrides['answer.part'] = async ({ id, index }) => {
      if (id !== 'picture') return
      indices.push(index)
      peak = Math.max(peak, ++active)
      if (index === 1) await firstPiece
      else if (index === 2) await until(() => indices.length >= 3, 'third picture part')
      active--
      return { part: pieces[index] }
    }
    await clickText('.changes-list .item', 'Images stash')
    try {
      await until(() => indices.length >= 4, 'picture parts overlap while the first waits')
    } finally {
      releasePart()
    }
    await until(() => page.$$eval('.cmp-panes .img-preview img', (imgs) => imgs.length === 2), 'Images stash first PNG loaded')
    delete overrides.git
    delete overrides['answer.part']
    const source = JSON.parse(pieces.join('')).src
    check(peak === 3 && eq(indices, [1, 2, 3, 4, 5, 6]) && await page.$$eval('.cmp-panes .img-preview img', (imgs, src) => imgs.some((img) => img.src === src), source), 'picture parts joined in order with at most three in flight')
    await sleep(150)
    const imagesStashFileImage = requests
      .filter((r) => r.input?.op === 'fileImage')
      .slice(imgReqsBeforeImages)
      .map((r) => r.input.args?.file)
    check(
      eq(imagesStashFileImage, ['pic.png', 'pic.png']),
      '2.3: remembered Compare with image first fetches only selected image once (no eager Unified duplicate or unselected image fetch)',
      JSON.stringify(imagesStashFileImage)
    )

    // Open Rich stash (blob.bin first, pic.png unselected): zero fileImage requests sent on open
    const imgReqsBeforeRich = requests.filter((r) => r.input?.op === 'fileImage').length
    await clickText('.changes-list .item', 'Rich stash')
    await until(() => page.$$eval('.cmp-file', (rs) => rs.some((r) => r.dataset.path === 'rewrite.txt')), 'Rich stash opened')
    await sleep(150)
    const richOpenFileImage = requests
      .filter((r) => r.input?.op === 'fileImage')
      .slice(imgReqsBeforeRich)
      .map((r) => r.input.args?.file)
    check(
      richOpenFileImage.length === 0,
      '2.3: remembered Compare sends zero fileImage requests for unselected images on open',
      JSON.stringify(richOpenFileImage)
    )

    const pickByPath = async (p) => {
      await page.$$eval('.cmp-file', (rs, target) => rs.find((r) => r.dataset.path === target)?.click(), p)
      await sleep(80)
    }

    // unequal.txt: 150-char old line vs 500-char new line + second short hunk; scrolling newCol or hNew to max stays at max without snapping back
    await pickByPath('unequal.txt')
    await until(() => page.$$eval('.cmp-block', (bs) => bs.length === 2), 'unequal.txt 2 hunks rendered')
    await sleep(80)
    const unequalScroll = await page.evaluate(async () => {
      const blocks = [...document.querySelectorAll('.cmp-block')]
      const old1 = blocks[0].querySelector('.cmp-side.old')
      const new1 = blocks[0].querySelector('.cmp-side.new')
      const old2 = blocks[1].querySelector('.cmp-side.old')
      const hOld = document.querySelector('.cmp-hbar .cmp-hscroll.old')
      const hNew = document.querySelector('.cmp-hbar .cmp-hscroll.new')
      const maxNew = new1.scrollWidth - new1.clientWidth
      // Scroll new1 to the far right and wait 5 animation frames
      new1.scrollLeft = maxNew
      new1.dispatchEvent(new Event('scroll'))
      for (let i = 0; i < 5; i++) await new Promise((r) => requestAnimationFrame(r))
      const afterNewColMax = {
        maxNew,
        new1: new1.scrollLeft,
        old1: old1.scrollLeft,
        old2: old2.scrollLeft,
        hOld: hOld?.scrollLeft ?? -1,
        hNew: hNew?.scrollLeft ?? -1
      }
      // Reset to 0 then scroll via hNew to max and wait 5 animation frames
      hNew.scrollLeft = 0
      hNew.dispatchEvent(new Event('scroll'))
      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r))
      const maxHNew = hNew.scrollWidth - hNew.clientWidth
      hNew.scrollLeft = maxHNew
      hNew.dispatchEvent(new Event('scroll'))
      for (let i = 0; i < 5; i++) await new Promise((r) => requestAnimationFrame(r))
      const afterHNewMax = {
        maxHNew,
        new1: new1.scrollLeft,
        old1: old1.scrollLeft,
        old2: old2.scrollLeft,
        hNew: hNew.scrollLeft
      }
      return { afterNewColMax, afterHNewMax }
    })
    check(
      unequalScroll.afterNewColMax.maxNew > 500 &&
        Math.abs(unequalScroll.afterNewColMax.new1 - unequalScroll.afterNewColMax.maxNew) <= 2 &&
        Math.abs(unequalScroll.afterNewColMax.old1 - unequalScroll.afterNewColMax.maxNew) <= 2 &&
        Math.abs(unequalScroll.afterNewColMax.old2 - unequalScroll.afterNewColMax.maxNew) <= 2 &&
        Math.abs(unequalScroll.afterNewColMax.hNew - unequalScroll.afterNewColMax.maxNew) <= 2 &&
        Math.abs(unequalScroll.afterHNewMax.new1 - unequalScroll.afterHNewMax.maxHNew) <= 2 &&
        Math.abs(unequalScroll.afterHNewMax.old1 - unequalScroll.afterHNewMax.maxHNew) <= 2,
      '2.3: unequal-width columns and shorter hunks stay scrolled to the end of the longest line without snapping back',
      JSON.stringify(unequalScroll)
    )

    // empty.txt: non-blank empty-side + note state
    await pickByPath('empty.txt')
    const emptyNewCheck = await page.evaluate(() => ({
      hasOldEmptySide: !!document.querySelector('.cmp-panes .cmp-side.old.empty-side'),
      hasNewSide: !!document.querySelector('.cmp-panes .cmp-side.new'),
      note: document.querySelector('.cmp-panes .dv-note')?.textContent.trim() || ''
    }))
    check(
      emptyNewCheck.hasOldEmptySide && emptyNewCheck.hasNewSide && /empty/i.test(emptyNewCheck.note),
      '2.3: empty new file renders .cmp-side.old.empty-side and an empty-file note',
      JSON.stringify(emptyNewCheck)
    )

    // added.txt: empty left column, all right lines add, and scrolling a wide added line does not snap back
    await pickByPath('added.txt')
    await sleep(80)
    const addedCheck = await page.evaluate(async () => {
      const newCol = document.querySelector('.cmp-side.new')
      const maxNew = newCol ? newCol.scrollWidth - newCol.clientWidth : 0
      if (newCol && maxNew > 0) {
        newCol.scrollLeft = maxNew
        newCol.dispatchEvent(new Event('scroll'))
        for (let i = 0; i < 5; i++) await new Promise((r) => requestAnimationFrame(r))
      }
      return {
        oldLines: document.querySelectorAll('.cmp-side.old .cmp-line').length,
        newAdds: document.querySelectorAll('.cmp-side.new .cmp-line.add').length,
        maxNew,
        scrolledNew: newCol ? newCol.scrollLeft : -1
      }
    })
    check(
      addedCheck.oldLines === 0 &&
        addedCheck.newAdds === 3 &&
        addedCheck.maxNew > 300 &&
        Math.abs(addedCheck.scrolledNew - addedCheck.maxNew) <= 2,
      '2.3: added file shows empty left column, added lines on right, and scrolls wide lines without snap-back',
      JSON.stringify(addedCheck)
    )

    // deleted.txt: empty right column, all left lines del
    await pickByPath('deleted.txt')
    const deletedCheck = await page.evaluate(() => ({
      oldDels: document.querySelectorAll('.cmp-side.old .cmp-line.del').length,
      newLines: document.querySelectorAll('.cmp-side.new .cmp-line').length
    }))
    check(deletedCheck.oldDels === 3 && deletedCheck.newLines === 0, '2.3: deleted file shows deleted lines on left and empty right column', JSON.stringify(deletedCheck))

    // mod_new.txt: renamed with change shows old path over left and new path over right
    await pickByPath('mod_new.txt')
    await until(() => page.$('.cmp-panes .cmp-block'), 'mod_new.txt block rendered')
    const renModCheck = await page.evaluate(() => ({
      oldPath: document.querySelector('.cmp-paths .cmp-path.old')?.textContent.trim() || '',
      newPath: document.querySelector('.cmp-paths .cmp-path.new')?.textContent.trim() || '',
      hasBlock: !!document.querySelector('.cmp-block')
    }))
    check(
      renModCheck.oldPath === 'mod_old.txt' && renModCheck.newPath === 'mod_new.txt' && renModCheck.hasBlock,
      '2.3: renamed file with changes shows old path left, new path right, and diff panes',
      JSON.stringify(renModCheck)
    )

    // pure_new.txt: renamed without changes shows both paths and a note
    await pickByPath('pure_new.txt')
    const renPureCheck = await page.evaluate(() => ({
      oldPath: document.querySelector('.cmp-paths .cmp-path.old')?.textContent.trim() || '',
      newPath: document.querySelector('.cmp-paths .cmp-path.new')?.textContent.trim() || '',
      note: document.querySelector('.cmp-panes .dv-note')?.textContent.trim() || '',
      hasBlock: !!document.querySelector('.cmp-block')
    }))
    check(
      renPureCheck.oldPath === 'pure_old.txt' && renPureCheck.newPath === 'pure_new.txt' && /rename/i.test(renPureCheck.note) && !renPureCheck.hasBlock,
      '2.3: pure rename shows both paths and a renamed-only note with no diff blocks',
      JSON.stringify(renPureCheck)
    )

    // pic.png: image preview
    await pickByPath('pic.png')
    await until(() => page.$$eval('.cmp-panes .img-preview img', (imgs) => imgs.length === 2), 'PNG image preview loaded')
    const pngCheck = await page.evaluate(() => ({
      imgs: document.querySelectorAll('.cmp-panes .img-preview img').length,
      hasBlock: !!document.querySelector('.cmp-block')
    }))
    check(pngCheck.imgs === 2 && !pngCheck.hasBlock, '2.3: changed PNG shows existing before/after image preview and no panes', JSON.stringify(pngCheck))

    // blob.bin: binary note and no panes
    await pickByPath('blob.bin')
    const binCheck = await page.evaluate(() => ({
      note: document.querySelector('.cmp-panes .dv-note')?.textContent.trim() || '',
      hasBlock: !!document.querySelector('.cmp-block'),
      hasSide: !!document.querySelector('.cmp-side')
    }))
    check(
      binCheck.note.includes('Binary file') && !binCheck.hasBlock && !binCheck.hasSide,
      '2.3: non-image binary file shows existing binary note and no panes',
      JSON.stringify(binCheck)
    )

    // rewrite.txt: word mark on version line, NO word mark on completely rewritten line, vertical scroll moves both columns together, read-only
    await pickByPath('rewrite.txt')
    await until(() => page.$('.cmp-side.old .cmp-line[data-n="4"]'), 'rewrite.txt rendered')
    const rwCheck = await page.evaluate(async () => {
      const l2 = document.querySelector('.cmp-side.old .cmp-line.del[data-n="2"]')
      const r2 = document.querySelector('.cmp-side.new .cmp-line.add[data-n="2"]')
      const l4 = document.querySelector('.cmp-side.old .cmp-line.del[data-n="4"]')
      const r4 = document.querySelector('.cmp-side.new .cmp-line.add[data-n="4"]')
      const panes = document.querySelector('.cmp-panes')
      const beforeScroll = {
        l40: document.querySelector('.cmp-side.old .cmp-line[data-n="40"]')?.getBoundingClientRect().top ?? 0,
        r40: document.querySelector('.cmp-side.new .cmp-line[data-n="40"]')?.getBoundingClientRect().top ?? 0
      }
      panes.scrollTop = 300
      await new Promise((r) => requestAnimationFrame(r))
      const afterScroll = {
        scrollTop: panes.scrollTop,
        l40: document.querySelector('.cmp-side.old .cmp-line[data-n="40"]')?.getBoundingClientRect().top ?? 0,
        r40: document.querySelector('.cmp-side.new .cmp-line[data-n="40"]')?.getBoundingClientRect().top ?? 0
      }
      const editableCount = panes.querySelectorAll('input, textarea, [contenteditable="true"], [contenteditable=""]').length
      return {
        v2LeftMarks: [...(l2?.querySelectorAll('mark') || [])].map((m) => m.textContent),
        v2RightMarks: [...(r2?.querySelectorAll('mark') || [])].map((m) => m.textContent),
        v4LeftMarks: l4?.querySelectorAll('mark').length ?? -1,
        v4RightMarks: r4?.querySelectorAll('mark').length ?? -1,
        beforeScroll,
        afterScroll,
        editableCount
      }
    })
    check(
      rwCheck.v2LeftMarks.length > 0 &&
        rwCheck.v2RightMarks.length > 0 &&
        rwCheck.v4LeftMarks === 0 &&
        rwCheck.v4RightMarks === 0,
      '2.3: word change marks differing words; completely rewritten line has no word marks',
      JSON.stringify({ v2L: rwCheck.v2LeftMarks, v2R: rwCheck.v2RightMarks, v4L: rwCheck.v4LeftMarks, v4R: rwCheck.v4RightMarks })
    )
    check(
      rwCheck.afterScroll.scrollTop > 100 &&
        rwCheck.afterScroll.l40 < rwCheck.beforeScroll.l40 - 100 &&
        Math.abs(rwCheck.afterScroll.l40 - rwCheck.afterScroll.r40) <= 0.5,
      '2.3: vertical scrolling moves both columns together and keeps rows level',
      JSON.stringify({ before: rwCheck.beforeScroll, after: rwCheck.afterScroll })
    )

    // Read-only check: focus pane, type a letter, nothing changes
    const beforeTypeText = await page.$eval('.cmp-panes', (el) => el.textContent)
    const reqsBeforeType = requests.length
    await page.$eval('.cmp-panes', (el) => el.focus())
    await page.keyboard.type('hello')
    await sleep(50)
    const afterTypeText = await page.$eval('.cmp-panes', (el) => el.textContent)
    // the panel's own background refreshes may land meanwhile; typing must send nothing else
    const BACKGROUND = new Set(['status', 'ciStatus', 'refs', 'stashList', 'log', 'mr.branch', 'reviews.list', 'repo.inside'])
    const typedReqs = requests.slice(reqsBeforeType).map((r) => r.input?.op || r.name).filter((n) => !BACKGROUND.has(n))
    check(
      rwCheck.editableCount === 0 && beforeTypeText === afterTypeText && typedReqs.length === 0,
      '2.3: panes are read-only with no editable controls and typing changes nothing',
      JSON.stringify({ editableCount: rwCheck.editableCount, textSame: beforeTypeText === afterTypeText, typedReqs, all: requests.slice(reqsBeforeType).map((r) => r.input?.op || r.name) })
    )

    // Visual & WCAG AA contrast check in both dark and light themes
    await page.screenshot({ path: path.join(SHOTS, 'compare-dark.png') })
    const measureContrast = () =>
      page.evaluate(() => {
        const parse = (c) => {
          const m = c.match(/[\d.]+/g)
          if (!m) return [0, 0, 0, 0]
          if (c.startsWith('color(srgb')) {
            return [+m[0] * 255, +m[1] * 255, +m[2] * 255, m[3] == null ? 1 : +m[3]]
          }
          return [+m[0], +m[1], +m[2], m[3] == null ? 1 : +m[3]]
        }
        const over = (fg, bg) => {
          const a = fg[3]
          return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]
        }
        const effBg = (el) => {
          const stack = []
          for (let cur = el; cur; cur = cur.parentElement) stack.push(parse(getComputedStyle(cur).backgroundColor))
          let bg = [17, 18, 22, 1]
          for (let i = stack.length - 1; i >= 0; i--) bg = over(stack[i], bg)
          return bg
        }
        const lum = ([r, g, b]) => {
          const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
        }
        const ratio = (c1, c2) => {
          const l1 = lum(c1)
          const l2 = lum(c2)
          return +((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2)
        }
        const checkSel = (sel) => {
          const el = document.querySelector(sel)
          if (!el) return null
          const fg = parse(getComputedStyle(el).color)
          const bg = effBg(el)
          return ratio(over(fg, bg), bg)
        }
        return {
          name: checkSel('.cmp-name'),
          lineText: checkSel('.cmp-line .c'),
          lineNum: checkSel('.cmp-line .n'),
          addText: checkSel('.cmp-line.add .c'),
          delText: checkSel('.cmp-line.del .c')
        }
      })
    const darkContrast = await measureContrast()
    await page.evaluate(() => {
      document.documentElement.classList.remove('dark')
      document.documentElement.style.setProperty('--orca-background', '#ffffff')
      document.documentElement.style.setProperty('--orca-foreground', '#18181b')
    })
    await sleep(100)
    await page.screenshot({ path: path.join(SHOTS, 'compare-light.png') })
    const lightContrast = await measureContrast()
    check(
      Object.values(darkContrast).every((r) => r >= 4.5) && Object.values(lightContrast).every((r) => r >= 4.5),
      '2.3: text contrast >= 4.5:1 in both dark and light themes',
      JSON.stringify({ darkContrast, lightContrast })
    )

    // Empty delete stash (separate stash so git emits deleted file mode rather than a rename)
    await clickText('.changes-list .item', 'Empty delete stash')
    await until(() => page.$('.cmp-panes .cmp-side.new.empty-side'), 'Empty delete stash rendered')
    const emptyDelCheck = await page.evaluate(() => ({
      hasOldSide: !!document.querySelector('.cmp-panes .cmp-side.old'),
      hasNewEmptySide: !!document.querySelector('.cmp-panes .cmp-side.new.empty-side'),
      note: document.querySelector('.cmp-panes .dv-note')?.textContent.trim() || ''
    }))
    check(
      emptyDelCheck.hasOldSide && emptyDelCheck.hasNewEmptySide && /empty/i.test(emptyDelCheck.note),
      '2.3: empty deleted file renders .cmp-side.new.empty-side and an empty-file note',
      JSON.stringify(emptyDelCheck)
    )

    // Restore dark theme before Phase 3 checks
    await page.evaluate(() => {
      document.documentElement.classList.add('dark')
      document.documentElement.style.removeProperty('--orca-background')
      document.documentElement.style.removeProperty('--orca-foreground')
    })
    await sleep(60)

    // ---- Phase 3: Whole files for local diffs (Task 3.1 & Task 3.2) ----
    const fileTextReqsSince = (idx) =>
      requests.slice(idx).filter((r) => r.name === 'git' && r.input?.op === 'fileText')
    const closeSheets = async () => {
      while (await page.$('.sheet .sheet-close')) {
        await page.$eval('.sheet .sheet-close', (b) => b.click())
        await sleep(60)
      }
      await until(() => page.evaluate(() => !document.querySelector('.sheet')), 'sheets closed')
    }
    const refreshUI = async () => {
      const reqBefore = requests.length
      await page.$eval('header button[title="Refresh"]', (b) => b.click())
      await until(() => requests.slice(reqBefore).some((r) => r.name === 'git' && r.input?.op === 'status'), 'refresh status sent')
      await until(
        () =>
          page.evaluate(
            () =>
              !document.querySelector('#toolbar [data-op="refresh"]')?.classList.contains('working') &&
              !document.querySelector('#main')?.classList.contains('stale') &&
              !document.querySelector('#main .skeleton-list')
          ),
        'UI refreshed'
      )
      await sleep(80)
    }
    const dragSheetGripTo = async (targetWidth) => {
      await until(() => page.$('.sheet .sheet-grip'), 'sheet grip visible')
      // a sheet put back (Back from a sheet over it) slides in again: grab the grip where it ends up
      await page.evaluate(() => Promise.all((document.querySelector('.sheet-host > .sheet')?.getAnimations() || []).map((a) => a.finished.catch(() => {}))))
      const geom = await page.evaluate(() => {
        const host = document.querySelector('.sheet-host')
        const sheet = document.querySelector('.sheet-host > .sheet')
        const grip = sheet?.querySelector('.sheet-grip')
        if (!host || !sheet || !grip) return null
        const hr = host.getBoundingClientRect()
        const gr = grip.getBoundingClientRect()
        return { hostRight: hr.right, gripX: gr.left + gr.width / 2, gripY: gr.top + gr.height / 2 }
      })
      if (!geom) return 0
      const targetX = geom.hostRight - targetWidth
      await page.mouse.move(geom.gripX, geom.gripY)
      await page.mouse.down()
      await page.mouse.move(targetX, geom.gripY, { steps: 6 })
      await page.mouse.up()
      await sleep(80)
      return page.$eval('.sheet-host > .sheet', (el) => Math.round(el.getBoundingClientRect().width))
    }

    // 3.1.1: long.txt whole file with folded unchanged parts and Split parity
    await openTab('Stash')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Primary stash'))), 'stash tab for 3.1')
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[0]?.click()
    })
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 5), 'primary stash 5 files for 3.1')
    await pickByPath('long.txt')
    await until(() => page.$$eval('.cmp-fold', (bs) => bs.length === 2), 'long.txt folded bars rendered')
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

    const longFoldState = await page.evaluate(() => ({
      folds: [...document.querySelectorAll('.cmp-fold')].map((b) => ({ tag: b.tagName, text: b.textContent.trim() })),
      oldNums: [...document.querySelectorAll('.cmp-side.old .cmp-line')].map((el) => Number(el.dataset.n)),
      newNums: [...document.querySelectorAll('.cmp-side.new .cmp-line')].map((el) => Number(el.dataset.n)),
      delNums: [...document.querySelectorAll('.cmp-side.old .cmp-line.del')].map((el) => Number(el.dataset.n)),
      addNums: [...document.querySelectorAll('.cmp-side.new .cmp-line.add')].map((el) => Number(el.dataset.n)),
      note: document.querySelector('.cmp-note')?.textContent.trim() || ''
    }))
    check(
      eq(longFoldState.folds, [
        { tag: 'BUTTON', text: '96 hidden lines' },
        { tag: 'BUTTON', text: '97 hidden lines' }
      ]) &&
        eq(longFoldState.oldNums, [97, 98, 99, 100, 101, 102, 103]) &&
        eq(longFoldState.newNums, [97, 98, 99, 100, 101, 102, 103]) &&
        eq(longFoldState.delNums, PRIMARY_BASELINE[3].del) &&
        eq(longFoldState.addNums, PRIMARY_BASELINE[3].add) &&
        !longFoldState.note,
      '3.1: long.txt shows lines 97-103 with 96/97 hidden-line bars and matches Split baseline',
      JSON.stringify(longFoldState)
    )

    // Measure .cmp-fold contrast in dark and light themes
    const foldContrast = await page.evaluate(async () => {
      const parse = (c) => {
        const m = c.match(/[\d.]+/g)
        if (!m) return [0, 0, 0, 0]
        if (c.startsWith('color(srgb')) return [+m[0] * 255, +m[1] * 255, +m[2] * 255, m[3] == null ? 1 : +m[3]]
        return [+m[0], +m[1], +m[2], m[3] == null ? 1 : +m[3]]
      }
      const over = (fg, bg) => {
        const a = fg[3]
        return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]
      }
      const effBg = (el) => {
        const stack = []
        for (let cur = el; cur; cur = cur.parentElement) stack.push(parse(getComputedStyle(cur).backgroundColor))
        let bg = [17, 18, 22, 1]
        for (let i = stack.length - 1; i >= 0; i--) bg = over(stack[i], bg)
        return bg
      }
      const lum = ([r, g, b]) => {
        const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
      }
      const ratio = (c1, c2) => {
        const l1 = lum(c1)
        const l2 = lum(c2)
        return +((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2)
      }
      const measure = () => {
        const el = document.querySelector('.cmp-fold')
        if (!el) return 0
        const fg = parse(getComputedStyle(el).color)
        const bg = effBg(el)
        return ratio(over(fg, bg), bg)
      }
      const dark = measure()
      document.documentElement.classList.remove('dark')
      document.documentElement.classList.add('light')
      document.documentElement.style.setProperty('--orca-background', '#ffffff')
      document.documentElement.style.setProperty('--orca-foreground', '#18181b')
      await new Promise((r) => setTimeout(r, 160))
      await new Promise((r) => requestAnimationFrame(r))
      const light = measure()
      document.documentElement.classList.remove('light')
      document.documentElement.classList.add('dark')
      document.documentElement.style.removeProperty('--orca-background')
      document.documentElement.style.removeProperty('--orca-foreground')
      await new Promise((r) => setTimeout(r, 160))
      await new Promise((r) => requestAnimationFrame(r))
      return { dark, light }
    })
    check(
      foldContrast.dark >= 4.5 && foldContrast.light >= 4.5,
      '3.1: .cmp-fold button contrast >= 4.5:1 in dark and light themes',
      JSON.stringify(foldContrast)
    )

    // 3.1.2: Clicking upper .cmp-fold reveals 1..96 and keeps line 97 within 2 px; clicking lower .cmp-fold keeps line 103 in place and reveals 104..200
    const foldOpenCheck = await page.evaluate(async () => {
      const panes = document.querySelector('.cmp-panes')
      const line97Before = panes.querySelector('.cmp-side.new .cmp-line[data-n="97"]').getBoundingClientRect().top
      const upperBtn = panes.querySelectorAll('.cmp-fold')[0]
      upperBtn.click()
      await new Promise((r) => requestAnimationFrame(r))
      const line97After = panes.querySelector('.cmp-side.new .cmp-line[data-n="97"]').getBoundingClientRect().top
      const oldAfterUpper = [...panes.querySelectorAll('.cmp-side.old .cmp-line')].map((el) => Number(el.dataset.n))
      const newAfterUpper = [...panes.querySelectorAll('.cmp-side.new .cmp-line')].map((el) => Number(el.dataset.n))
      const foldsAfterUpper = [...panes.querySelectorAll('.cmp-fold')].map((b) => b.textContent.trim())
      // Scroll down to reveal lower bar and open it
      panes.scrollTop = panes.scrollHeight
      await new Promise((r) => requestAnimationFrame(r))
      const scrollBeforeLower = panes.scrollTop
      const line103Before = panes.querySelector('.cmp-side.new .cmp-line[data-n="103"]').getBoundingClientRect().top
      panes.querySelector('.cmp-fold').click()
      await new Promise((r) => requestAnimationFrame(r))
      const scrollAfterLower = panes.scrollTop
      const line103After = panes.querySelector('.cmp-side.new .cmp-line[data-n="103"]').getBoundingClientRect().top
      const oldAfterLower = [...panes.querySelectorAll('.cmp-side.old .cmp-line')].map((el) => Number(el.dataset.n))
      const newAfterLower = [...panes.querySelectorAll('.cmp-side.new .cmp-line')].map((el) => Number(el.dataset.n))
      const foldsAfterLower = panes.querySelectorAll('.cmp-fold').length
      return {
        top97Diff: Math.abs(line97After - line97Before),
        has1to96Old: oldAfterUpper.slice(0, 96).every((n, i) => n === i + 1),
        has1to96New: newAfterUpper.slice(0, 96).every((n, i) => n === i + 1),
        foldsAfterUpper,
        top103Diff: Math.abs(line103After - line103Before),
        scrollLowerDiff: Math.abs(scrollAfterLower - scrollBeforeLower),
        totalOld: oldAfterLower.length,
        totalNew: newAfterLower.length,
        has104to200Old: oldAfterLower.slice(103, 200).every((n, i) => n === i + 104),
        has104to200New: newAfterLower.slice(103, 200).every((n, i) => n === i + 104),
        foldsAfterLower
      }
    })
    check(
      foldOpenCheck.top97Diff <= 2 &&
        foldOpenCheck.has1to96Old &&
        foldOpenCheck.has1to96New &&
        eq(foldOpenCheck.foldsAfterUpper, ['97 hidden lines']) &&
        foldOpenCheck.top103Diff <= 2 &&
        foldOpenCheck.scrollLowerDiff <= 2 &&
        foldOpenCheck.totalOld === 200 &&
        foldOpenCheck.totalNew === 200 &&
        foldOpenCheck.has104to200Old &&
        foldOpenCheck.has104to200New &&
        foldOpenCheck.foldsAfterLower === 0,
      '3.1: clicking upper and lower .cmp-fold reveals lines 1-96 and 104-200 in both panes and preserves scroll position within 2 px',
      JSON.stringify(foldOpenCheck)
    )

    // 3.1.3: Zero fileText requests for stash untracked, added, deleted, and pure rename
    const reqIdxUntracked = requests.length
    await pickByPath('sub/untracked.txt')
    await until(() => page.$$eval('.cmp-side.new .cmp-line.add', (ls) => ls.length === 2), 'untracked file drawn from diff')
    const untrackedCheck = {
      reqs: fileTextReqsSince(reqIdxUntracked).length,
      adds: await page.$$eval('.cmp-side.new .cmp-line.add', (ls) => ls.length),
      folds: await page.$$eval('.cmp-fold', (bs) => bs.length),
      notes: await page.$$eval('.cmp-note', (ns) => ns.length)
    }
    await clickText('.changes-list .item', 'Rich stash')
    await until(() => page.$$eval('.cmp-file', (rs) => rs.some((r) => r.dataset.path === 'added.txt')), 'Rich stash for zero-request check')
    const reqIdxRichZero = requests.length
    await pickByPath('added.txt')
    await until(() => page.$$eval('.cmp-side.new .cmp-line.add', (ls) => ls.length === 3), 'added.txt drawn')
    const addedZero = {
      adds: await page.$$eval('.cmp-side.new .cmp-line.add', (ls) => ls.length),
      folds: await page.$$eval('.cmp-fold', (bs) => bs.length)
    }
    await pickByPath('deleted.txt')
    await until(() => page.$$eval('.cmp-side.old .cmp-line.del', (ls) => ls.length === 3), 'deleted.txt drawn')
    const deletedZero = {
      dels: await page.$$eval('.cmp-side.old .cmp-line.del', (ls) => ls.length),
      folds: await page.$$eval('.cmp-fold', (bs) => bs.length)
    }
    await pickByPath('pure_new.txt')
    await until(() => page.$eval('.cmp-panes', (el) => /rename/i.test(el.textContent)), 'pure_new.txt note drawn')
    const richZeroReqs = fileTextReqsSince(reqIdxRichZero).map((r) => r.input.args?.file)
    check(
      untrackedCheck.reqs === 0 &&
        untrackedCheck.adds === 2 &&
        untrackedCheck.folds === 0 &&
        untrackedCheck.notes === 0 &&
        addedZero.adds === 3 &&
        addedZero.folds === 0 &&
        deletedZero.dels === 3 &&
        deletedZero.folds === 0 &&
        richZeroReqs.length === 0,
      '3.1: added, deleted, stash untracked, and pure rename draw from diff alone with zero fileText requests',
      JSON.stringify({ untrackedCheck, addedZero, deletedZero, richZeroReqs })
    )

    // 3.1.4: Held-back loading placeholder, deduplication (A -> B -> A), stale answer protection
    const releaseA = gateFileText('a.txt')
    const releaseB = gateFileText('b.txt')
    const reqIdxGate = requests.length
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[0]?.click()
    })
    await until(() => page.$('.cmp-panes .cmp-loading'), 'loading placeholder shown for held a.txt')
    const hasPlaceholder = await page.$eval('.cmp-panes .cmp-loading', (el) => !!el.textContent.trim())
    await pickByPath('b.txt')
    await pickByPath('a.txt')
    await pickByPath('b.txt')
    await sleep(100)
    const gateReqs = fileTextReqsSince(reqIdxGate).map((r) => r.input.args?.file)
    const countA = gateReqs.filter((f) => f === 'a.txt').length
    const countB = gateReqs.filter((f) => f === 'b.txt').length
    // Release A while B is selected: B must remain selected and A must not draw
    releaseA()
    await sleep(140)
    const afterReleaseA = await page.evaluate(() => ({
      selPath: document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path || '',
      stillLoading: !!document.querySelector('.cmp-panes .cmp-loading'),
      hasAText: !!document.querySelector('.cmp-panes')?.textContent.includes('line 3 new')
    }))
    releaseB()
    await until(() => page.$('.cmp-side.new .cmp-line.add[data-n="6"]'), 'b.txt rendered after release')
    const afterReleaseB = await page.evaluate(() => ({
      selPath: document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path || '',
      hasBText: !!document.querySelector('.cmp-panes')?.textContent.includes('added 4'),
      hasNote: !!document.querySelector('.cmp-note')
    }))
    clearFileTextHooks()
    check(
      hasPlaceholder &&
        countA === 1 &&
        countB === 1 &&
        afterReleaseA.selPath === 'b.txt' &&
        afterReleaseA.stillLoading &&
        !afterReleaseA.hasAText &&
        afterReleaseB.selPath === 'b.txt' &&
        afterReleaseB.hasBText &&
        !afterReleaseB.hasNote,
      '3.1: held-back answer shows placeholder, A->B->A sends 1 request each, and stale A leaves B on screen',
      JSON.stringify({ hasPlaceholder, countA, countB, afterReleaseA, afterReleaseB })
    )

    // 3.1.5: Rejected fileText shows hunks with error note, no dialog, other files keep working
    failFileText('dir/wide.txt', 'simulated host failure')
    await pickByPath('dir/wide.txt')
    await until(() => page.$('.cmp-panes .cmp-note'), 'error note shown for rejected fileText')
    const failCheck = await page.evaluate(() => ({
      note: document.querySelector('.cmp-panes .cmp-note')?.textContent.trim() || '',
      hasBlock: !!document.querySelector('.cmp-panes .cmp-block'),
      hasLine2: !!document.querySelector('.cmp-side.new .cmp-line.add[data-n="2"]'),
      hasDialog: !!document.querySelector('.overlay, .dialog')
    }))
    // Measure .cmp-note contrast in dark & light themes
    const noteContrast = await page.evaluate(async () => {
      const parse = (c) => {
        const m = c.match(/[\d.]+/g)
        if (!m) return [0, 0, 0, 0]
        if (c.startsWith('color(srgb')) return [+m[0] * 255, +m[1] * 255, +m[2] * 255, m[3] == null ? 1 : +m[3]]
        return [+m[0], +m[1], +m[2], m[3] == null ? 1 : +m[3]]
      }
      const over = (fg, bg) => {
        const a = fg[3]
        return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]
      }
      const effBg = (el) => {
        const stack = []
        for (let cur = el; cur; cur = cur.parentElement) stack.push(parse(getComputedStyle(cur).backgroundColor))
        let bg = [17, 18, 22, 1]
        for (let i = stack.length - 1; i >= 0; i--) bg = over(stack[i], bg)
        return bg
      }
      const lum = ([r, g, b]) => {
        const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
      }
      const ratio = (c1, c2) => {
        const l1 = lum(c1)
        const l2 = lum(c2)
        return +((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2)
      }
      const measure = () => {
        const el = document.querySelector('.cmp-panes .cmp-note')
        if (!el) return 0
        const fg = parse(getComputedStyle(el).color)
        const bg = effBg(el)
        return ratio(over(fg, bg), bg)
      }
      const dark = measure()
      document.documentElement.classList.remove('dark')
      document.documentElement.classList.add('light')
      document.documentElement.style.setProperty('--orca-background', '#ffffff')
      document.documentElement.style.setProperty('--orca-foreground', '#18181b')
      await new Promise((r) => setTimeout(r, 160))
      await new Promise((r) => requestAnimationFrame(r))
      const light = measure()
      document.documentElement.classList.remove('light')
      document.documentElement.classList.add('dark')
      document.documentElement.style.removeProperty('--orca-background')
      document.documentElement.style.removeProperty('--orca-foreground')
      await new Promise((r) => setTimeout(r, 160))
      await new Promise((r) => requestAnimationFrame(r))
      return { dark, light }
    })
    clearFileTextHooks()
    await pickByPath('long.txt')
    await until(() => page.$$eval('.cmp-fold', (bs) => bs.length === 2), 'selecting long.txt works after error')
    const afterFailOther = await page.evaluate(() => ({
      folds: document.querySelectorAll('.cmp-fold').length,
      hasNote: !!document.querySelector('.cmp-note')
    }))
    check(
      failCheck.note.includes('simulated host failure') &&
        failCheck.hasBlock &&
        failCheck.hasLine2 &&
        !failCheck.hasDialog &&
        afterFailOther.folds === 2 &&
        !afterFailOther.hasNote &&
        noteContrast.dark >= 4.5 &&
        noteContrast.light >= 4.5,
      '3.1: rejected fileText falls back to hunks with error note (contrast >= 4.5:1), no dialog, and other files keep working',
      JSON.stringify({ failCheck, afterFailOther, noteContrast })
    )

    // 3.1.6: Cut diff (\n… (truncated)): last file (tracked, added, deleted) gets cut note & 0 fileText; earlier file shown whole
    const primaryRealDiff = await handlers.git({ repo: REPO, op: 'stashShow', args: { ref: 'stash@{0}' } })
    // the stash list reads a stash by its commit
    const primaryHash = execFileSync('git', ['rev-parse', 'stash@{0}'], { cwd: REPO, encoding: 'utf8' }).trim()
    const isPrimary = (args) => args?.ref === 'stash@{0}' || args?.hash === primaryHash
    overrides.git = async (input, next) => {
      if (input?.op === 'stashShow' && isPrimary(input.args)) return primaryRealDiff + '\n… (truncated)'
      return next()
    }
    await clickText('.changes-list .item', 'Empty delete stash')
    await until(() => page.$('.cmp-panes .cmp-side.new.empty-side'), 'switch away before cut diff #1')
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[0]?.click()
    })
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 5), 'cut diff #1 opened')
    await pickByPath('long.txt')
    await until(() => page.$$eval('.cmp-fold', (bs) => bs.length === 2), 'earlier file long.txt shown whole in cut diff')
    const cutEarlierOk = await page.evaluate(() => document.querySelectorAll('.cmp-fold').length === 2 && !document.querySelector('.cmp-note'))
    const reqIdxCutAdd = requests.length
    await pickByPath('sub/untracked.txt')
    await until(() => page.$('.cmp-note'), 'cut added last file note shown')
    const cutAddedLast = {
      note: await page.$eval('.cmp-note', (el) => el.textContent.trim()),
      reqs: fileTextReqsSince(reqIdxCutAdd).length
    }
    // Cut diff where last file is a tracked changed file (b.txt)
    const cutTrackedPatch = primaryRealDiff.slice(0, primaryRealDiff.indexOf('diff --git a/dir/wide.txt')) + '\n… (truncated)'
    overrides.git = async (input, next) => {
      if (input?.op === 'stashShow' && isPrimary(input.args)) return cutTrackedPatch
      return next()
    }
    await clickText('.changes-list .item', 'Empty delete stash')
    await until(() => page.$('.cmp-panes .cmp-side.new.empty-side'), 'switch away before cut diff #2')
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[0]?.click()
    })
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 2), 'cut diff #2 (a.txt, b.txt) opened')
    const reqIdxCutTracked = requests.length
    await pickByPath('b.txt')
    await until(() => page.$('.cmp-note'), 'cut tracked last file note shown')
    const cutTrackedLast = {
      note: await page.$eval('.cmp-note', (el) => el.textContent.trim()),
      hasBlock: !!(await page.$('.cmp-block')),
      reqs: fileTextReqsSince(reqIdxCutTracked).length
    }
    // Cut diff where last file is a deleted file
    const cutDeletedPatch =
      primaryRealDiff.slice(0, primaryRealDiff.indexOf('diff --git a/b.txt')) +
      'diff --git a/gone_cut.txt b/gone_cut.txt\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/gone_cut.txt\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-d1\n-d2\n-d3\n… (truncated)'
    overrides.git = async (input, next) => {
      if (input?.op === 'stashShow' && isPrimary(input.args)) return cutDeletedPatch
      return next()
    }
    await clickText('.changes-list .item', 'Empty delete stash')
    await until(() => page.$('.cmp-panes .cmp-side.new.empty-side'), 'switch away before cut diff #3')
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
      items[0]?.click()
    })
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 2), 'cut diff #3 (a.txt, gone_cut.txt) opened')
    const reqIdxCutDel = requests.length
    await pickByPath('gone_cut.txt')
    await until(() => page.$('.cmp-note'), 'cut deleted last file note shown')
    const cutDeletedLast = {
      note: await page.$eval('.cmp-note', (el) => el.textContent.trim()),
      reqs: fileTextReqsSince(reqIdxCutDel).length
    }
    delete overrides.git
    check(
      cutEarlierOk &&
        /cut/i.test(cutAddedLast.note) &&
        cutAddedLast.reqs === 0 &&
        /cut/i.test(cutTrackedLast.note) &&
        cutTrackedLast.hasBlock &&
        cutTrackedLast.reqs === 0 &&
        /cut/i.test(cutDeletedLast.note) &&
        cutDeletedLast.reqs === 0,
      '3.1: truncated diff marks last file (tracked, added, or deleted) with cut note and 0 fileText requests while earlier file loads whole',
      JSON.stringify({ cutEarlierOk, cutAddedLast, cutTrackedLast, cutDeletedLast })
    )

    // Create Phase 3 git fixtures (keeping Phase 2 fixtures already verified above untouched)
    g('checkout', '--', 'work.txt', 'work2.txt')
    write('gap10.txt', Array.from({ length: 16 }, (_, i) => `g${i + 1}`).join('\n') + '\n')
    write('insert3.txt', Array.from({ length: 60 }, (_, i) => `ins ${i + 1}`).join('\n') + '\n')
    write('delete3.txt', Array.from({ length: 60 }, (_, i) => `del ${i + 1}`).join('\n') + '\n')
    write('src/a file#1.txt', Array.from({ length: 40 }, (_, i) => `sp ${i + 1}`).join('\n') + '\n')
    write('café.txt', Array.from({ length: 40 }, (_, i) => `cf ${i + 1}`).join('\n') + '\n')
    write('disk_edit.txt', Array.from({ length: 40 }, (_, i) => `de ${i + 1}`).join('\n') + '\n')
    write('three_way.txt', Array.from({ length: 50 }, (_, i) => `tw ${i + 1}`).join('\n') + '\n')
    write('big60k.txt', Array.from({ length: 60000 }, (_, i) => `b${i + 1}`).join('\n') + '\n')
    write('shrink.txt', 's\n'.repeat(20001))
    write('limit20k.txt', Array.from({ length: 20000 }, (_, i) => `l${String(i + 1).padStart(5, '0')}_${'z'.repeat(i === 0 ? 193 : 44)}`).join('\n') + '\n')
    write('hist.txt', Array.from({ length: 60 }, (_, i) => `h ${i + 1}`).join('\n') + '\n')
    write('merge_f.txt', Array.from({ length: 60 }, (_, i) => `m ${i + 1}`).join('\n') + '\n')
    write('cmp_file.txt', Array.from({ length: 60 }, (_, i) => `c ${i + 1}`).join('\n') + '\n')
    write('conflict_f.txt', Array.from({ length: 60 }, (_, i) => `cf ${i + 1}`).join('\n') + '\n')
    g(
      'add',
      '--',
      'gap10.txt',
      'insert3.txt',
      'delete3.txt',
      'src/a file#1.txt',
      'café.txt',
      'disk_edit.txt',
      'three_way.txt',
      'big60k.txt',
      'shrink.txt',
      'limit20k.txt',
      'hist.txt',
      'merge_f.txt',
      'cmp_file.txt',
      'conflict_f.txt'
    )
    g('commit', '-qm', 'Phase 3 fixtures')

    // Phase3 stash: gap10, insert3, delete3, src/a file#1.txt, café.txt
    write(
      'gap10.txt',
      Array.from({ length: 16 }, (_, i) => (i === 2 ? 'g3 changed' : i === 13 ? 'g14 changed' : `g${i + 1}`)).join('\n') + '\n'
    )
    const insLines = Array.from({ length: 60 }, (_, i) => `ins ${i + 1}`)
    insLines.splice(30, 0, 'new middle 1', 'new middle 2', 'new middle 3')
    write('insert3.txt', insLines.join('\n') + '\n')
    const delLines = Array.from({ length: 60 }, (_, i) => `del ${i + 1}`)
    delLines.splice(30, 3)
    write('delete3.txt', delLines.join('\n') + '\n')
    write('src/a file#1.txt', Array.from({ length: 40 }, (_, i) => (i === 19 ? 'sp 20 changed' : `sp ${i + 1}`)).join('\n') + '\n')
    write('café.txt', Array.from({ length: 40 }, (_, i) => (i === 19 ? 'cf 20 changed' : `cf ${i + 1}`)).join('\n') + '\n')
    g('stash', 'push', '-u', '-m', 'Phase3 stash')

    // Large stash: a.txt, big60k.txt (60k), shrink.txt (20001->100), limit20k.txt (20k ~1 MB), add20001.txt (20001 added)
    write('a.txt', 'line 1\nline 2\nline 3 large\nline 4\nline 5\n')
    write('big60k.txt', Array.from({ length: 60000 }, (_, i) => (i === 29999 ? 'b30000 changed' : `b${i + 1}`)).join('\n') + '\n')
    write('shrink.txt', 's\n'.repeat(100))
    write(
      'limit20k.txt',
      Array.from({ length: 20000 }, (_, i) =>
        i === 9999 ? `l10000_${'y'.repeat(44)}` : `l${String(i + 1).padStart(5, '0')}_${'z'.repeat(i === 0 ? 193 : 44)}`
      ).join('\n') + '\n'
    )
    write('add20001.txt', 'x\n'.repeat(20001))
    g('stash', 'push', '-u', '-m', 'Large stash')

    await refreshUI()
    await openTab('Stash')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Phase3 stash'))), 'Phase3 stash listed')
    await clickText('.changes-list .item', 'Phase3 stash')
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 5 && r.some((x) => x.dataset.path === 'gap10.txt')), 'Phase3 stash 5 files')

    // 3.1.7: gap10 (two changes with 10 unchanged lines between them -> all 10 shown, 0 bars)
    await pickByPath('gap10.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'gap10.txt' && document.querySelectorAll('.cmp-side.new .cmp-line').length === 16),
      'gap10.txt all 16 lines rendered'
    )
    const gap10Check = await page.evaluate(() => ({
      lines: document.querySelectorAll('.cmp-side.new .cmp-line').length,
      folds: document.querySelectorAll('.cmp-fold').length,
      note: document.querySelector('.cmp-note')?.textContent.trim() || ''
    }))
    check(
      gap10Check.lines === 16 && gap10Check.folds === 0 && !gap10Check.note,
      '3.1: file with two changes and 10 unchanged lines between them shows all lines with no bar',
      JSON.stringify(gap10Check)
    )

    // 3.1.8: insert-only 3 lines and delete-only 3 lines in middle
    await pickByPath('insert3.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'insert3.txt' && document.querySelectorAll('.cmp-fold').length === 2),
      'insert3.txt folded bars rendered'
    )
    const ins3Check = await page.evaluate(() => ({
      folds: document.querySelectorAll('.cmp-fold').length,
      adds: document.querySelectorAll('.cmp-side.new .cmp-line.add').length,
      fills: document.querySelectorAll('.cmp-side.old .cmp-line.fill').length,
      note: document.querySelector('.cmp-note')?.textContent.trim() || ''
    }))
    await pickByPath('delete3.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'delete3.txt' && document.querySelectorAll('.cmp-fold').length === 2),
      'delete3.txt folded bars rendered'
    )
    const del3Check = await page.evaluate(() => ({
      folds: document.querySelectorAll('.cmp-fold').length,
      dels: document.querySelectorAll('.cmp-side.old .cmp-line.del').length,
      fills: document.querySelectorAll('.cmp-side.new .cmp-line.fill').length,
      note: document.querySelector('.cmp-note')?.textContent.trim() || ''
    }))
    check(
      ins3Check.folds === 2 &&
        ins3Check.adds === 3 &&
        ins3Check.fills === 3 &&
        !ins3Check.note &&
        del3Check.folds === 2 &&
        del3Check.dels === 3 &&
        del3Check.fills === 3 &&
        !del3Check.note,
      '3.1: insert-only 3 lines and delete-only 3 lines in middle are each shown whole with folded bars',
      JSON.stringify({ ins3Check, del3Check })
    )

    // 3.1.9: Filenames src/a file#1.txt and café.txt shown whole
    await pickByPath('src/a file#1.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'src/a file#1.txt' && document.querySelectorAll('.cmp-fold').length === 2),
      'src/a file#1.txt shown whole'
    )
    const specialSpaceOk = await page.evaluate(() => document.querySelectorAll('.cmp-fold').length === 2 && !document.querySelector('.cmp-note'))
    await pickByPath('café.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'café.txt' && document.querySelectorAll('.cmp-fold').length === 2),
      'café.txt shown whole'
    )
    const specialCafeOk = await page.evaluate(() => document.querySelectorAll('.cmp-fold').length === 2 && !document.querySelector('.cmp-note'))
    check(
      specialSpaceOk && specialCafeOk,
      '3.1: filenames src/a file#1.txt and café.txt are shown whole with folded bars',
      JSON.stringify({ specialSpaceOk, specialCafeOk })
    )

    // 3.1.10: Large files (60k changed, 20,001 added, 20,001->100 old-side over limit, 20k ~1 MB under limit)
    await clickText('.changes-list .item', 'Large stash')
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 5 && r.some((x) => x.dataset.path === 'big60k.txt')), 'Large stash 5 files')
    await pickByPath('big60k.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'big60k.txt' && !!document.querySelector('.cmp-note')),
      'big60k.txt too-large note shown'
    )
    const big60kNote = await page.$eval('.cmp-note', (el) => el.textContent.trim())
    const big60kFolds = await page.$$eval('.cmp-fold', (bs) => bs.length)
    const tClickStart = Date.now()
    await page.$$eval('.cmp-file', (rs) => rs.find((r) => r.dataset.path === 'a.txt')?.click())
    await until(() => page.$('.cmp-side.new .cmp-line.add[data-n="3"]'), 'a.txt rendered after big60k.txt')
    const big60kSwitchMs = Date.now() - tClickStart
    check(
      /too large/i.test(big60kNote) && big60kFolds === 0 && big60kSwitchMs < 1000,
      `3.1: 60,000-line changed file falls back with too-large note and switching file responds in ${big60kSwitchMs} ms (< 1000 ms)`,
      JSON.stringify({ big60kNote, big60kFolds, big60kSwitchMs })
    )

    const reqIdxAdd20k1 = requests.length
    await pickByPath('add20001.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'add20001.txt' && !!document.querySelector('.cmp-note')),
      'add20001.txt too-large note shown'
    )
    const add20k1Check = await page.evaluate(() => ({
      note: document.querySelector('.cmp-note')?.textContent.trim() || '',
      adds: document.querySelectorAll('.cmp-side.new .cmp-line.add').length,
      hasShowAll: !!document.querySelector('.dv-more button')
    }))
    const add20k1Reqs = fileTextReqsSince(reqIdxAdd20k1).length
    check(
      /too large/i.test(add20k1Check.note) && add20k1Check.adds === 3000 && add20k1Check.hasShowAll && add20k1Reqs === 0,
      '3.1: 20,001-line added file shows too-large note, first 3,000 lines with Show all link, and 0 fileText requests',
      JSON.stringify({ add20k1Check, add20k1Reqs })
    )

    await pickByPath('shrink.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'shrink.txt' && !!document.querySelector('.cmp-note')),
      'shrink.txt (20,001 old -> 100 new) too-large note shown'
    )
    const shrinkCheck = await page.evaluate(() => ({
      note: document.querySelector('.cmp-note')?.textContent.trim() || '',
      folds: document.querySelectorAll('.cmp-fold').length
    }))
    check(
      /too large/i.test(shrinkCheck.note) && shrinkCheck.folds === 0,
      '3.1: file with 20,001 old lines and 100 new lines shows too-large note and hunks only',
      JSON.stringify(shrinkCheck)
    )

    const t20kStart = Date.now()
    await pickByPath('limit20k.txt')
    await until(() => page.$$eval('.cmp-fold', (bs) => bs.length === 2), 'limit20k.txt folded bars rendered')
    const limit20kLoadMs = Date.now() - t20kStart
    const limit20kFolded = await page.evaluate(() => ({
      folds: [...document.querySelectorAll('.cmp-fold')].map((b) => b.textContent.trim()),
      hasNote: !!document.querySelector('.cmp-note'),
      hasMore: !!document.querySelector('.dv-more')
    }))
    const t20kUnfoldStart = Date.now()
    const unfoldTiming = await page.evaluate(async () => {
      const t0 = performance.now()
      document.querySelectorAll('.cmp-fold')[0]?.click()
      const t1 = performance.now()
      document.querySelectorAll('.cmp-fold')[0]?.click()
      const t2 = performance.now()
      await new Promise((r) => requestAnimationFrame(r))
      const t3 = performance.now()
      const newCount = document.querySelectorAll('.cmp-side.new .cmp-line').length
      const t4 = performance.now()
      return {
        click1Ms: Math.round(t1 - t0),
        click2Ms: Math.round(t2 - t1),
        paintMs: Math.round(t3 - t2),
        afterQueryMs: Math.round(t4 - t3),
        newCount
      }
    })
    const limit20kUnfoldMs = Date.now() - t20kUnfoldStart
    const limit20kFull = await page.evaluate(() => ({
      oldCount: document.querySelectorAll('.cmp-side.old .cmp-line').length,
      newCount: document.querySelectorAll('.cmp-side.new .cmp-line').length,
      folds: document.querySelectorAll('.cmp-fold').length,
      hasMore: !!document.querySelector('.dv-more')
    }))
    check(
      eq(limit20kFolded.folds, ['9996 hidden lines', '9997 hidden lines']) &&
        !limit20kFolded.hasNote &&
        !limit20kFolded.hasMore &&
        limit20kFull.oldCount === 20000 &&
        limit20kFull.newCount === 20000 &&
        limit20kFull.folds === 0 &&
        !limit20kFull.hasMore &&
        limit20kLoadMs < 1000 &&
        Math.max(unfoldTiming.click1Ms, unfoldTiming.click2Ms) < 1000 &&
        limit20kUnfoldMs < 1000,
      `3.1: 20,000-line ~1 MB file shows whole with bars (load ${limit20kLoadMs} ms, click1 ${unfoldTiming.click1Ms} ms, click2 ${unfoldTiming.click2Ms} ms, paint ${unfoldTiming.paintMs} ms, total ${limit20kUnfoldMs} ms) and draws all 20,000 lines with no Show all link`,
      JSON.stringify({ limit20kFolded, limit20kFull, limit20kLoadMs, unfoldTiming, limit20kUnfoldMs })
    )

    // Regression (F3 + F4): scrolling vertically into a chunk with a wider line expands .cmp-hbar,
    // and scrolling horizontally back to 0 while that chunk is off-screen resets its scrollLeft to 0 on return
    const chunkHScrollCheck = await page.evaluate(async () => {
      const waitFrames = async (n = 3) => {
        for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r))
      }
      const panes = document.querySelector('.cmp-panes')
      const hNew = document.querySelector('.cmp-hbar .cmp-hscroll.new')
      const chunk0 = document.querySelector('.cmp-block.cmp-chunk')
      const c0Old = chunk0?.querySelector('.cmp-side.old')
      const c0New = chunk0?.querySelector('.cmp-side.new')
      panes.scrollTop = 0
      panes.dispatchEvent(new Event('scroll'))
      await waitFrames(3)
      const expandedMax = hNew ? hNew.scrollWidth - hNew.clientWidth : 0
      if (hNew && expandedMax > 100) {
        hNew.scrollLeft = 180
        hNew.dispatchEvent(new Event('scroll'))
        await waitFrames(3)
      }
      const scrolledRight = c0New?.scrollLeft ?? -1
      panes.scrollTop = 100000
      panes.dispatchEvent(new Event('scroll'))
      await waitFrames(3)
      if (hNew) {
        hNew.scrollLeft = 0
        hNew.dispatchEvent(new Event('scroll'))
        await waitFrames(3)
      }
      panes.scrollTop = 0
      panes.dispatchEvent(new Event('scroll'))
      await waitFrames(3)
      return {
        expandedMax,
        scrolledRight,
        returnedOldX: c0Old?.scrollLeft ?? -1,
        returnedNewX: c0New?.scrollLeft ?? -1
      }
    })
    check(
      chunkHScrollCheck.expandedMax > 200 &&
        chunkHScrollCheck.scrolledRight >= 170 &&
        chunkHScrollCheck.returnedOldX === 0 &&
        chunkHScrollCheck.returnedNewX === 0,
      '3.1: chunked 20k file expands horizontal scrollbar on vertical scroll and resets off-screen chunk scrollLeft to 0 on return',
      JSON.stringify(chunkHScrollCheck)
    )

    // 3.1.11: Unstaged file edited on disk after diff loaded (outside every hunk, same line count) -> refresh note, no lines outside hunks
    write('disk_edit.txt', Array.from({ length: 40 }, (_, i) => (i === 19 ? 'de 20 diffed' : `de ${i + 1}`)).join('\n') + '\n')
    await refreshUI()
    await openTab('Commit')
    await until(() => page.$('.changes-list .item[data-path="disk_edit.txt"]'), 'disk_edit.txt listed in Changes')
    const releaseDisk = gateFileText('disk_edit.txt')
    await page.$eval('.changes-list .item[data-path="disk_edit.txt"]', (el) => el.click())
    await until(() => fileTextHooks.get('disk_edit.txt')?.asked, 'disk_edit.txt fileText requested')
    // Mutate line 2 on disk (outside hunk around line 20, exact same 40 lines!) before releasing fileText
    write(
      'disk_edit.txt',
      Array.from({ length: 40 }, (_, i) => (i === 1 ? 'de 2 mutated outside hunk' : i === 19 ? 'de 20 diffed' : `de ${i + 1}`)).join('\n') + '\n'
    )
    releaseDisk()
    await until(() => page.$('.cmp-panes .cmp-note'), 'refresh note shown after disk edit')
    const diskEditCheck = await page.evaluate(() => ({
      note: document.querySelector('.cmp-panes .cmp-note')?.textContent.trim() || '',
      hasLine20: !!document.querySelector('.cmp-side.new .cmp-line[data-n="20"]'),
      hasLine2OutsideHunk: !!document.querySelector('.cmp-side.new .cmp-line[data-n="2"]'),
      folds: document.querySelectorAll('.cmp-fold').length
    }))
    clearFileTextHooks()
    g('checkout', '--', 'disk_edit.txt')
    check(
      /refresh/i.test(diskEditCheck.note) && diskEditCheck.hasLine20 && !diskEditCheck.hasLine2OutsideHunk && diskEditCheck.folds === 0,
      '3.1: unstaged file edited on disk outside hunks after diff loaded shows refresh note and no line outside hunks',
      JSON.stringify(diskEditCheck)
    )

    // Regression (F1): truncated unstaged diff suppresses .hunk-btn on the final incomplete hunk in Unified while keeping earlier hunk actions
    write('disk_edit.txt', Array.from({ length: 40 }, (_, i) => (i === 1 ? 'de 2 cut' : i === 37 ? 'de 38 cut' : `de ${i + 1}`)).join('\n') + '\n')
    await refreshUI()
    await until(() => page.$('.changes-list .item[data-path="disk_edit.txt"]'), 'disk_edit.txt listed for truncated hunk-btn check')
    const twoHunkTruncDiff = [
      'diff --git a/disk_edit.txt b/disk_edit.txt',
      'index 1111111..2222222 100644',
      '--- a/disk_edit.txt',
      '+++ b/disk_edit.txt',
      '@@ -1,4 +1,4 @@',
      ' de 1',
      '-de 2',
      '+de 2 cut',
      ' de 3',
      ' de 4',
      '@@ -36,4 +36,4 @@',
      ' de 36',
      ' de 37',
      '-de 38',
      '+de 38 cut',
      '… (truncated)'
    ].join('\n')
    overrides.git = async (input, next) => {
      if (input?.op === 'diff' && input.args?.file === 'disk_edit.txt') return twoHunkTruncDiff
      return next()
    }
    await page.$eval('.changes-list .item[data-path="disk_edit.txt"]', (el) => el.click())
    await until(() => page.$('.cmp-panes .cmp-note'), 'truncated disk_edit.txt opened in Compare')
    await clickText('.dv-bar .segmented button', 'Unified')
    await until(() => page.$$eval('.dv .dv-hunk', (hs) => hs.length === 2), 'two hunks rendered in Unified for truncated diff')
    const truncHunkBtns = await page.$$eval('.dv .dv-hunk', (hs) =>
      hs.map((hk) => [...hk.querySelectorAll('.hunk-btn')].map((b) => b.textContent.trim()))
    )
    await clickText('.dv-bar .segmented button', 'Compare')
    await until(() => page.$('.dv.cmp'), 'returned to Compare after F1 check')
    delete overrides.git
    g('checkout', '--', 'disk_edit.txt')
    check(
      eq(truncHunkBtns, [['Discard', 'Stage'], []]),
      '3.1: truncated unstaged diff suppresses .hunk-btn on final incomplete hunk in Unified while keeping earlier hunk buttons',
      JSON.stringify(truncHunkBtns)
    )

    // 3.1.12: Staged and unstaged file whose HEAD, index, and worktree versions all differ are each shown whole with a bar and no note
    write('three_way.txt', Array.from({ length: 50 }, (_, i) => (i === 24 ? 'index v2' : `tw ${i + 1}`)).join('\n') + '\n')
    g('add', 'three_way.txt')
    write('three_way.txt', Array.from({ length: 50 }, (_, i) => (i === 24 ? 'worktree v3' : `tw ${i + 1}`)).join('\n') + '\n')
    await refreshUI()
    await until(
      () =>
        page.evaluate(
          () =>
            !!document.querySelector('.changes-list .item[data-path="three_way.txt"][data-staged="1"]') &&
            !!document.querySelector('.changes-list .item[data-path="three_way.txt"][data-staged="0"]')
        ),
      'three_way.txt listed in both Staged and Changes'
    )
    const reqIdxStaged = requests.length
    await page.$eval('.changes-list .item[data-path="three_way.txt"][data-staged="1"]', (el) => el.click())
    await until(() => page.$$eval('.cmp-fold', (bs) => bs.length === 2), 'staged three_way.txt shown whole')
    const stagedThreeWay = await page.evaluate(() => ({
      folds: document.querySelectorAll('.cmp-fold').length,
      note: document.querySelector('.cmp-note')?.textContent.trim() || '',
      old25: document.querySelector('.cmp-side.old .cmp-line.del[data-n="25"] .c')?.textContent || '',
      new25: document.querySelector('.cmp-side.new .cmp-line.add[data-n="25"] .c')?.textContent || ''
    }))
    const stagedRefs = fileTextReqsSince(reqIdxStaged).map((r) => r.input.args?.ref)

    const reqIdxUnstaged = requests.length
    await page.$eval('.changes-list .item[data-path="three_way.txt"][data-staged="0"]', (el) => el.click())
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-side.new .cmp-line.add[data-n="25"] .c')?.textContent === 'worktree v3'),
      'unstaged three_way.txt shown whole'
    )
    const unstagedThreeWay = await page.evaluate(() => ({
      folds: document.querySelectorAll('.cmp-fold').length,
      note: document.querySelector('.cmp-note')?.textContent.trim() || '',
      old25: document.querySelector('.cmp-side.old .cmp-line.del[data-n="25"] .c')?.textContent || '',
      new25: document.querySelector('.cmp-side.new .cmp-line.add[data-n="25"] .c')?.textContent || ''
    }))
    const unstagedRefs = fileTextReqsSince(reqIdxUnstaged).map((r) => r.input.args?.ref)
    g('reset', 'HEAD', '--', 'three_way.txt')
    g('checkout', '--', 'three_way.txt')
    check(
      stagedThreeWay.folds === 2 &&
        !stagedThreeWay.note &&
        stagedThreeWay.old25 === 'tw 25' &&
        stagedThreeWay.new25 === 'index v2' &&
        eq(stagedRefs, [':']) &&
        unstagedThreeWay.folds === 2 &&
        !unstagedThreeWay.note &&
        unstagedThreeWay.old25 === 'index v2' &&
        unstagedThreeWay.new25 === 'worktree v3' &&
        eq(unstagedRefs, ['']),
      '3.1: staged and unstaged versions of a 3-way differing file each render whole with bars and no note',
      JSON.stringify({ stagedThreeWay, stagedRefs, unstagedThreeWay, unstagedRefs })
    )

    // ---- Task 3.2: Other local diff views offer whole files ----
    // Prepare commits, merge commit, compare branch, and conflict branch
    write('hist.txt', Array.from({ length: 60 }, (_, i) => (i === 29 ? 'h 30 edit 1' : `h ${i + 1}`)).join('\n') + '\n')
    g('add', 'hist.txt')
    g('commit', '-qm', 'Edit hist commit')
    const editCommitHash = g('rev-parse', 'HEAD')

    write('hist.txt', Array.from({ length: 60 }, (_, i) => (i === 29 ? 'h 30 edit 1' : i === 4 ? 'h 5 edit 2' : `h ${i + 1}`)).join('\n') + '\n')
    g('add', 'hist.txt')
    g('commit', '-qm', 'Second hist commit')

    g('checkout', '-qb', 'topic')
    write('merge_f.txt', Array.from({ length: 60 }, (_, i) => (i === 29 ? 'm 30 topic' : `m ${i + 1}`)).join('\n') + '\n')
    g('add', 'merge_f.txt')
    g('commit', '-qm', 'Topic merge edit')

    g('checkout', '-q', 'main')
    write('a.txt', 'line 1 main side\nline 2\nline 3 old\nline 4\nline 5\n')
    g('add', 'a.txt')
    g('commit', '-qm', 'Main side commit')
    g('merge', '--no-ff', 'topic', '-m', 'Merge topic branch')
    const mergeCommitHash = g('rev-parse', 'HEAD')

    g('checkout', '-qb', 'cmp-branch')
    write('cmp_file.txt', Array.from({ length: 60 }, (_, i) => (i === 29 ? 'c 30 compare' : `c ${i + 1}`)).join('\n') + '\n')
    g('add', 'cmp_file.txt')
    g('commit', '-qm', 'Compare branch edit')

    g('checkout', '-q', 'main')
    g('checkout', '-qb', 'conflict-branch')
    write('conflict_f.txt', Array.from({ length: 60 }, (_, i) => (i === 29 ? 'theirs line 30' : `cf ${i + 1}`)).join('\n') + '\n')
    g('add', 'conflict_f.txt')
    g('commit', '-qm', 'Conflict theirs')

    g('checkout', '-q', 'main')
    write('conflict_f.txt', Array.from({ length: 60 }, (_, i) => (i === 29 ? 'ours line 30' : `cf ${i + 1}`)).join('\n') + '\n')
    g('add', 'conflict_f.txt')
    g('commit', '-qm', 'Conflict ours')

    // Reset stored sheet widths so we test dragging the sheet grip from default width
    const resetSheetWidths = () =>
      page.evaluate(() => {
        localStorage.removeItem('gitx.sheetWidth')
        localStorage.removeItem('gitx.wideSheetWidth')
      })
    await resetSheetWidths()

    // 3.2.1: Commit's file
    await refreshUI()
    await openTab('Graph')
    await until(() => page.$$eval('.commit-row', (rs) => rs.some((r) => r.textContent.includes('Edit hist commit'))), 'Edit hist commit visible in Graph')
    await clickText('.commit-row', 'Edit hist commit')
    await until(() => page.$$eval('.sheet .item', (rs) => rs.some((r) => r.textContent.includes('hist.txt'))), 'hist.txt listed in commit details')
    const reqIdxCommit = requests.length
    await clickText('.sheet .item', 'hist.txt')
    await until(() => page.$('.sheet .dv'), 'commit file diff sheet opened')
    await dragSheetGripTo(900)
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'commit file whole diff folded bars rendered')
    const commitViewCheck = await page.evaluate(() => ({
      folds: document.querySelectorAll('.sheet .dv.cmp .cmp-fold').length,
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || ''
    }))
    const commitReqs = fileTextReqsSince(reqIdxCommit).map((r) => ({ ref: r.input.args?.ref, file: r.input.args?.file }))
    await closeSheets()
    check(
      commitViewCheck.folds >= 1 && !commitViewCheck.note && eq(commitReqs, [{ ref: editCommitHash, file: 'hist.txt' }]),
      '3.2: commit file view loads whole file with folded bar, no note, and fileText ref = commit hash',
      JSON.stringify({ commitViewCheck, commitReqs, editCommitHash })
    )

    // 3.2.2: Merge commit's file (against first parent)
    await resetSheetWidths()
    await clickText('.commit-row', 'Merge topic branch')
    await until(() => page.$$eval('.sheet .item', (rs) => rs.some((r) => r.textContent.includes('merge_f.txt'))), 'merge_f.txt listed in merge commit details')
    const reqIdxMerge = requests.length
    await clickText('.sheet .item', 'merge_f.txt')
    await until(() => page.$('.sheet .dv'), 'merge commit file diff sheet opened')
    await dragSheetGripTo(900)
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'merge commit file whole diff folded bars rendered')
    const mergeViewCheck = await page.evaluate(() => ({
      folds: document.querySelectorAll('.sheet .dv.cmp .cmp-fold').length,
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || ''
    }))
    const mergeReqs = fileTextReqsSince(reqIdxMerge).map((r) => ({ ref: r.input.args?.ref, file: r.input.args?.file }))
    await closeSheets()
    check(
      mergeViewCheck.folds >= 1 && !mergeViewCheck.note && eq(mergeReqs, [{ ref: mergeCommitHash, file: 'merge_f.txt' }]),
      '3.2: merge commit file view loads whole file with folded bar, no note, and fileText ref = merge commit hash',
      JSON.stringify({ mergeViewCheck, mergeReqs, mergeCommitHash })
    )

    // 3.2.3: File History with a commit picked (drag to 1,200 px and assert .fx-diff >= 720 px)
    await resetSheetWidths()
    write('hist.txt', Array.from({ length: 60 }, (_, i) => (i === 0 ? 'h 1 temp' : `h ${i + 1}`)).join('\n') + '\n')
    await refreshUI()
    await openTab('Commit')
    await until(() => page.$('.changes-list .item[data-path="hist.txt"]'), 'hist.txt in Commit tab for File History')
    await page.hover('.changes-list .item[data-path="hist.txt"]')
    await page.$eval('.changes-list .item[data-path="hist.txt"] button[title="More"]', (b) => b.click())
    await clickText('.menu button', 'File history')
    await until(() => page.$$eval('.fx-list .fx-row', (rs) => rs.some((r) => r.textContent.includes('Edit hist commit'))), 'File History commits listed')
    await dragSheetGripTo(1200)
    await until(() => page.$('.fx-diff .dv.cmp'), 'File History initial commit diff rendered in Compare')
    const fxDiffWidth = await page.$eval('.fx-diff', (el) => el.clientWidth)
    const reqIdxFx = requests.length
    await clickText('.fx-list .fx-row', 'Edit hist commit')
    await until(
      () =>
        page.evaluate(
          () =>
            !!document.querySelector('.fx-diff-head')?.textContent.includes('Edit hist commit') &&
            !!document.querySelector('.fx-diff .dv.cmp .cmp-fold')
        ),
      'File History whole diff folded bars rendered for Edit hist commit'
    )
    const fxCheck = await page.evaluate(() => ({
      folds: document.querySelectorAll('.fx-diff .dv.cmp .cmp-fold').length,
      note: document.querySelector('.fx-diff .cmp-note')?.textContent.trim() || ''
    }))
    const fxReqs = fileTextReqsSince(reqIdxFx).map((r) => ({ ref: r.input.args?.ref, file: r.input.args?.file }))
    // a sheet opened over the history and closed again: the diff still follows the width
    await clickText('.fx-diff-head button', 'Open commit')
    await until(() => page.$('.fx-diff').then((x) => !x), 'commit sheet replaces File History on screen')
    await page.$eval('.sheet .sheet-back', (b) => b.click())
    await until(() => page.$('.fx-diff .dv.cmp'), 'back on File History in Compare')
    await dragSheetGripTo(600)
    const fxNarrowAfterBack = await until(() => page.$('.fx-diff .dv:not(.cmp) .l'), 'File History falls back to Unified when narrowed after Back', 3000).then(() => true, () => false)
    await dragSheetGripTo(1200)
    check(fxNarrowAfterBack, '3.2: after Open commit and Back, narrowing File History still hides Compare')
    await closeSheets()
    g('checkout', '--', 'hist.txt')
    check(
      fxDiffWidth >= 720 && fxCheck.folds >= 1 && !fxCheck.note && eq(fxReqs, [{ ref: editCommitHash, file: 'hist.txt' }]),
      '3.2: File History view (.fx-diff >= 720 px) loads whole file with folded bar, no note, and fileText ref = commit hash',
      JSON.stringify({ fxDiffWidth, fxCheck, fxReqs, editCommitHash })
    )

    // 3.2.4: Comparison of two branches
    await resetSheetWidths()
    await refreshUI()
    await until(() => page.$('#side .item[data-drag-ref="cmp-branch"]'), 'cmp-branch listed in sidebar')
    await page.hover('#side .item[data-drag-ref="cmp-branch"]')
    await page.$eval('#side .item[data-drag-ref="cmp-branch"] button[title="More"]', (b) => b.click())
    await clickText('.menu button', 'Compare with main')
    await until(() => page.$$eval('.sheet .item', (rs) => rs.some((r) => r.textContent.includes('cmp_file.txt'))), 'cmp_file.txt listed in branch comparison')
    const reqIdxCompare = requests.length
    await clickText('.sheet .item', 'cmp_file.txt')
    await until(() => page.$('.sheet .dv'), 'branch comparison file diff opened')
    await dragSheetGripTo(900)
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'branch comparison whole diff folded bars rendered')
    const compareViewCheck = await page.evaluate(() => ({
      folds: document.querySelectorAll('.sheet .dv.cmp .cmp-fold').length,
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || ''
    }))
    const compareReqs = fileTextReqsSince(reqIdxCompare).map((r) => ({ ref: r.input.args?.ref, file: r.input.args?.file }))
    await closeSheets()
    check(
      // the second branch by the commit it was when the comparison was built
      compareViewCheck.folds >= 1 && !compareViewCheck.note && eq(compareReqs, [{ ref: g('rev-parse', 'cmp-branch'), file: 'cmp_file.txt' }]),
      '3.2: branch comparison view loads whole file with folded bar, no note, and fileText ref = second branch',
      JSON.stringify({ compareViewCheck, compareReqs })
    )

    // 3.2.5: Conflict result
    await resetSheetWidths()
    try {
      g('merge', 'conflict-branch')
    } catch {}
    await refreshUI()
    await until(() => page.$$eval('button', (bs) => bs.some((b) => b.textContent.includes('Resolve conflicts'))), 'Resolve conflicts button shown')
    await clickText('button', 'Resolve conflicts')
    await until(() => page.$('.cf-file[data-path="conflict_f.txt"]'), 'conflict_f.txt listed in Conflicts sheet')
    await page.evaluate(() => {
      const row = document.querySelector('.cf-file[data-path="conflict_f.txt"]')
      const btn = [...(row?.querySelectorAll('button') || [])].find((b) => b.textContent.trim() === 'Incoming')
      btn?.click()
    })
    await until(() => page.$('.cf-file.cf-ok button'), 'conflict_f.txt resolved with Review button')
    const reqIdxConflict = requests.length
    await clickText('.cf-file.cf-ok button', 'Review')
    await until(() => page.$('.sheet .dv'), 'conflict result diff opened')
    await dragSheetGripTo(900)
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'conflict result whole diff folded bars rendered')
    const conflictViewCheck = await page.evaluate(() => ({
      folds: document.querySelectorAll('.sheet .dv.cmp .cmp-fold').length,
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || ''
    }))
    const conflictReqs = fileTextReqsSince(reqIdxConflict).map((r) => ({ ref: r.input.args?.ref, file: r.input.args?.file }))
    await closeSheets()
    g('merge', '--abort')
    check(
      conflictViewCheck.folds >= 1 && !conflictViewCheck.note && eq(conflictReqs, [{ ref: ':', file: 'conflict_f.txt' }]),
      '3.2: conflict result view loads whole file with folded bar, no note, and fileText ref = index ":"',
      JSON.stringify({ conflictViewCheck, conflictReqs })
    )

    // ---- Task 4.3: Merge request diff in Compare, with line comments ----
    const gitBlobSha = (text) => {
      const buf = Buffer.from(text, 'utf8')
      return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')
    }
    const makeLines = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix} line ${i + 1}`)
    const makeChangedEntry = (rel, tag, { lines = 200, withIndex = true, split41 = false } = {}) => {
      const oldLines = makeLines(tag, lines)
      let newLines
      let hunkHead
      let hunkLines
      if (split41) {
        // Replace old line 41 with two lines (new 41 and new 42) so old/new numbers diverge after line 41
        newLines = [...oldLines.slice(0, 40), `${tag} new line 41`, `${tag} new line 42`, ...oldLines.slice(41)]
        hunkHead = '@@ -38,7 +38,8 @@'
        hunkLines = [
          ` ${oldLines[37]}`,
          ` ${oldLines[38]}`,
          ` ${oldLines[39]}`,
          `-${oldLines[40]}`,
          `+${tag} new line 41`,
          `+${tag} new line 42`,
          ` ${oldLines[41]}`,
          ` ${oldLines[42]}`,
          ` ${oldLines[43]}`
        ]
      } else {
        const at = lines >= 60 ? 41 : Math.floor(lines / 2)
        newLines = oldLines.map((l, i) => (i === at ? `${tag} new line ${at + 1}` : l))
        const start = at - 2
        hunkHead = `@@ -${start},7 +${start},7 @@`
        hunkLines = [
          ` ${oldLines[at - 3]}`,
          ` ${oldLines[at - 2]}`,
          ` ${oldLines[at - 1]}`,
          `-${oldLines[at]}`,
          `+${tag} new line ${at + 1}`,
          ` ${oldLines[at + 1]}`,
          ` ${oldLines[at + 2]}`,
          ` ${oldLines[at + 3]}`
        ]
      }
      const oldText = oldLines.join('\n') + '\n'
      const newText = newLines.join('\n') + '\n'
      const oldSha = gitBlobSha(oldText)
      const newSha = gitBlobSha(newText)
      const header = [`diff --git a/${rel} b/${rel}`]
      if (withIndex) header.push(`index ${oldSha.slice(0, 12)}..${newSha.slice(0, 12)} 100644`)
      header.push(`--- a/${rel}`, `+++ b/${rel}`, hunkHead, ...hunkLines)
      return {
        path: rel,
        diff: header.join('\n'),
        file: { text: newText, bytes: Buffer.byteLength(newText, 'utf8'), id: newSha }
      }
    }

    // Fixture 1: GitHub-form 86-file PR (f01.txt..f85.txt with real index lines, f86_deleted.txt deleted)
    const ghFiles = new Map()
    const ghOrder = []
    const ghParts = []
    for (let idx = 1; idx <= 85; idx++) {
      const tag = `f${String(idx).padStart(2, '0')}`
      const rel = `${tag}.txt`
      const entry = makeChangedEntry(rel, tag, { lines: 200, withIndex: true, split41: idx === 1 })
      ghOrder.push(rel)
      ghFiles.set(rel, entry.file)
      ghParts.push(entry.diff)
    }
    const delOldSha = gitBlobSha('gone line 1\ngone line 2\ngone line 3\n')
    ghOrder.push('f86_deleted.txt')
    ghParts.push(
      [
        'diff --git a/f86_deleted.txt b/f86_deleted.txt',
        'deleted file mode 100644',
        `index ${delOldSha.slice(0, 12)}..0000000`,
        '--- a/f86_deleted.txt',
        '+++ /dev/null',
        '@@ -1,3 +0,0 @@',
        '-gone line 1',
        '-gone line 2',
        '-gone line 3'
      ].join('\n')
    )
    const gh86Diff = ghParts.join('\n') + '\n'

    // Fixture 2: GitLab-form MR in the exact format worker/main.mjs gitlabChangeDiff builds (no index lines, head.pinned: true)
    const glChanged = makeChangedEntry('gl_changed.txt', 'gl', { lines: 200, withIndex: false })
    const glFiles = new Map([['gl_changed.txt', glChanged.file]])
    const gl4Diff = [
      glChanged.diff,
      [
        'diff --git a/gl_new.txt b/gl_new.txt',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/gl_new.txt',
        '@@ -0,0 +1,3 @@',
        '+gl new 1',
        '+gl new 2',
        '+gl new 3'
      ].join('\n'),
      [
        'diff --git a/gl_del.txt b/gl_del.txt',
        'deleted file mode 100644',
        '--- a/gl_del.txt',
        '+++ /dev/null',
        '@@ -1,3 +0,0 @@',
        '-gl del 1',
        '-gl del 2',
        '-gl del 3'
      ].join('\n'),
      [
        'diff --git a/gl_old.txt b/gl_renamed.txt',
        'rename from gl_old.txt',
        'rename to gl_renamed.txt'
      ].join('\n')
    ].join('\n')

    // Fixture 3: 3-file GitHub diff for fallback / cut / cutFiles / mismatch / error checks
    const fb1 = makeChangedEntry('c1.txt', 'c1', { lines: 80, withIndex: true })
    const fb2 = makeChangedEntry('c2.txt', 'c2', { lines: 80, withIndex: true })
    const fb3 = makeChangedEntry('c3.txt', 'c3', { lines: 80, withIndex: true })
    const fbNoIdx = makeChangedEntry('noindex.txt', 'ni', { lines: 80, withIndex: false })
    const fbFiles = new Map([
      ['c1.txt', fb1.file],
      ['c2.txt', fb2.file],
      ['c3.txt', fb3.file],
      ['noindex.txt', fbNoIdx.file]
    ])
    const fbThreeDiff = [fb1.diff, fb2.diff, fb3.diff].join('\n') + '\n'

    const nowSec = Math.floor(Date.now() / 1000)
    const mrItems = [
      {
        provider: 'github',
        host: 'github.com',
        repo: 'acme/app',
        number: 86,
        url: 'https://github.com/acme/app/pull/86',
        title: 'Large GitHub PR (86 files)',
        author: 'alice',
        source: 'feat/big',
        target: 'main',
        state: 'open',
        updated: nowSec,
        roles: ['review']
      },
      {
        provider: 'gitlab',
        host: 'gitlab.example.test',
        repo: 'acme/gl-app',
        number: 42,
        projectId: 42,
        url: 'https://gitlab.example.test/acme/gl-app/-/merge_requests/42',
        title: 'GitLab MR (4 kinds)',
        author: 'bob',
        source: 'feat/gl',
        target: 'main',
        state: 'open',
        updated: nowSec - 10,
        roles: ['assigned']
      },
      {
        provider: 'github',
        host: 'github.com',
        repo: 'acme/app',
        number: 101,
        url: 'https://github.com/acme/app/pull/101',
        title: 'Fallback GitHub PR',
        author: 'carol',
        source: 'feat/fallback',
        target: 'main',
        state: 'open',
        updated: nowSec - 20,
        roles: ['review']
      }
    ]

    let fbConfig = {
      diff: fbThreeDiff,
      cut: false,
      cutFiles: [],
      head: { sha: '3'.repeat(40), repo: 'acme/app', pinned: false },
      badIdFor: null,
      failFor: null
    }
    let commentRefusal = null
    const postedComments = []

    const reviewFileTextReqsSince = (idx) => requests.slice(idx).filter((r) => r.name === 'reviews.fileText')

    overrides['reviews.list'] = async () => ({
      items: mrItems,
      providers: [],
      errors: [],
      repoPath: null,
      repoHost: null
    })
    overrides['reviews.detail'] = async (input) => {
      const it = mrItems.find((m) => m.url === input?.url) || mrItems[0]
      return {
        title: it.title,
        body: 'Mock review description',
        state: 'open',
        draft: false,
        author: it.author,
        created: it.updated,
        url: it.url,
        source: it.source,
        target: it.target,
        headSha: 'a'.repeat(40),
        commits: [],
        comments: [],
        reviewers: [],
        assignees: [],
        labels: [],
        approvals: { given: 0, required: 0 },
        myApproved: false,
        stats: { files: it.number === 86 ? 86 : it.number === 42 ? 4 : 3, add: 10, del: 5 },
        merge: {}
      }
    }
    overrides['reviews.diff'] = async (input) => {
      if (input?.number === 86) {
        return {
          diff: gh86Diff,
          title: 'Large GitHub PR (86 files)',
          cut: false,
          cutFiles: [],
          head: { sha: '1'.repeat(40), repo: 'acme/app', pinned: false }
        }
      }
      if (input?.number === 42) {
        return {
          diff: gl4Diff,
          title: 'GitLab MR (4 kinds)',
          cut: false,
          cutFiles: [],
          head: { sha: '2'.repeat(40), repo: '42', pinned: true }
        }
      }
      return {
        diff: fbConfig.diff,
        title: 'Fallback GitHub PR',
        cut: fbConfig.cut,
        cutFiles: fbConfig.cutFiles,
        head: fbConfig.head
      }
    }
    overrides['reviews.fileText'] = async (input) => {
      if (input?.number === 86) {
        const entry = ghFiles.get(input.path)
        if (!entry) throw Object.assign(new Error(`404 ${input.path}`), { code: 'action_failed' })
        return { ...entry }
      }
      if (input?.number === 42) {
        const entry = glFiles.get(input.path)
        if (!entry) throw Object.assign(new Error(`404 ${input.path}`), { code: 'action_failed' })
        return { ...entry }
      }
      if (fbConfig.failFor && input?.path === fbConfig.failFor) {
        throw Object.assign(new Error('HTTP 404 Not Found'), { code: 'action_failed' })
      }
      const entry = fbFiles.get(input?.path)
      if (!entry) throw Object.assign(new Error(`404 ${input?.path}`), { code: 'action_failed' })
      if (fbConfig.badIdFor && input?.path === fbConfig.badIdFor) {
        return { text: entry.text, bytes: entry.bytes, id: 'deadbeef'.repeat(5) }
      }
      return { ...entry }
    }
    overrides['reviews.lineComment'] = async (input) => {
      if (commentRefusal) throw Object.assign(new Error(commentRefusal), { code: 'action_failed' })
      postedComments.push({ path: input?.path, side: input?.side, line: input?.line, body: input?.body })
      return { ok: true }
    }

    await openTab('MR / PR')
    await until(() => page.$('.reviews .history-bar button'), 'MR / PR view rendered')
    const alreadyListed = await page.$$eval('.review-row', (rs) => rs.some((r) => r.textContent.includes('Large GitHub PR')))
    if (!alreadyListed) await clickText('.reviews .history-bar button', 'Refresh')
    await until(() => page.$$eval('.review-row', (rs) => rs.some((r) => r.textContent.includes('Large GitHub PR'))), 'mock MRs listed')

    const openMrDiff = async (titleSnippet) => {
      await closeSheets()
      await resetSheetWidths()
      await clickText('.review-row', titleSnippet)
      await until(() => page.$('.sheet.mr-detail .mrd-tab'), `detail sheet for ${titleSnippet}`)
      await clickText('.sheet.mr-detail .mrd-tab', 'Changes')
      await until(() => page.$('.sheet .dv'), `diff sheet for ${titleSnippet}`)
    }

    // 4.3.1: In Unified and Split on the 86-file MR, zero reviews.fileText requests are sent
    await page.evaluate(() => localStorage.setItem('gitx.diffMode', JSON.stringify('unified')))
    const reqBeforeClassicMr = requests.length
    await openMrDiff('Large GitHub PR')
    await until(() => page.$('.sheet .dv .l'), '86-file MR rendered in Unified')
    await clickText('.sheet .dv-bar .segmented button', 'Split')
    await until(() => page.$('.sheet .dv .ds'), '86-file MR rendered in Split')
    const classicMrFileText = reviewFileTextReqsSince(reqBeforeClassicMr)
    check(
      classicMrFileText.length === 0,
      '4.3: Unified and Split on 86-file MR send zero reviews.fileText requests',
      JSON.stringify(classicMrFileText)
    )

    // 4.3.2: In Compare on the 86-file MR, .cmp-list holds all 86 files in exact diff order; opening + 3 more asks 4 times only
    const reqBeforeCmpMr = requests.length
    await clickText('.sheet .dv-bar .segmented button', 'Compare')
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), '86-file MR first file loaded whole in Compare')
    const mrListPaths = await page.$$eval('.sheet .cmp-list .cmp-file', (rs) => rs.map((r) => r.dataset.path))
    for (const [rel, marker] of [
      ['f05.txt', 'f05 new line 42'],
      ['f42.txt', 'f42 new line 42'],
      ['f85.txt', 'f85 new line 42']
    ]) {
      await page.$eval(`.sheet .cmp-list .cmp-file[data-path="${rel}"]`, (el) => el.click())
      await until(
        () => page.evaluate((m) => !!document.querySelector('.sheet .cmp-panes .cmp-fold') && !!document.querySelector('.sheet .cmp-panes')?.textContent.includes(m), marker),
        `${rel} loaded whole in Compare`
      )
    }
    const fourPaths = reviewFileTextReqsSince(reqBeforeCmpMr).map((r) => r.input?.path)
    check(
      mrListPaths.length === 86 && eq(mrListPaths, ghOrder) && eq(fourPaths, ['f01.txt', 'f05.txt', 'f42.txt', 'f85.txt']),
      '4.3: 86-file MR lists all 86 files in diff order and fetches reviews.fileText only for the 4 opened files',
      JSON.stringify({ count: mrListPaths.length, first3: mrListPaths.slice(0, 3), last2: mrListPaths.slice(-2), fourPaths })
    )

    // 4.3.3: Selecting the deleted 86th file draws it from diff alone with zero reviews.fileText requests
    const reqBeforeGhDel = requests.length
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="f86_deleted.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-side.new.empty-side'), 'deleted 86th file rendered in Compare')
    const ghDelState = await page.evaluate(() => ({
      emptyNew: !!document.querySelector('.sheet .cmp-side.new.empty-side'),
      delLines: document.querySelectorAll('.sheet .cmp-side.old .cmp-line.del').length,
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || ''
    }))
    const ghDelReqs = reviewFileTextReqsSince(reqBeforeGhDel)
    check(
      ghDelState.emptyNew && ghDelState.delLines === 3 && ghDelState.folds === 0 && !ghDelState.note && ghDelReqs.length === 0,
      '4.3: deleted 86th file draws from diff alone with zero reviews.fileText requests',
      JSON.stringify({ ghDelState, ghDelReqs })
    )

    // 4.3.4: Click new line 42 in right column -> comment dialog titled for f01.txt:42, submits side:'new', line:42
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="f01.txt"]', (el) => el.click())
    await until(
      () => page.evaluate(() => !!document.querySelector('.sheet .cmp-side.new .cmp-line.commentable[data-n="42"]')),
      'f01.txt new line 42 visible'
    )
    const commentsBeforeNew = postedComments.length
    await page.$eval('.sheet .cmp-side.new .cmp-line.commentable[data-n="42"]', (el) => el.click())
    await until(() => page.$('.overlay .dialog'), 'comment dialog opened for new line 42')
    const newDlgTitle = await page.$eval('.overlay .dialog h3', (el) => el.textContent.trim())
    await page.type('.overlay .dialog textarea', 'Review note on new line 42')
    await page.$eval('.overlay .dialog button[type="submit"]', (b) => b.click())
    await until(() => page.evaluate(() => !document.querySelector('.overlay .dialog')), 'new line 42 dialog closed')
    await until(() => postedComments.length > commentsBeforeNew, 'new line 42 comment posted')
    const newComment = postedComments[postedComments.length - 1]
    check(
      newDlgTitle === 'Comment on f01.txt:42' &&
        eq(newComment, { path: 'f01.txt', side: 'new', line: 42, body: 'Review note on new line 42' }),
      '4.3: clicking new line 42 in right column opens dialog for f01.txt:42 and posts side new, line 42',
      JSON.stringify({ newDlgTitle, newComment })
    )

    // 4.3.5: Click old line in left column -> posts side:'old' with the old line number (also checks ctx line where old=42 != new=43)
    const commentsBeforeOld = postedComments.length
    await page.$eval('.sheet .cmp-side.old .cmp-line.commentable[data-n="41"]', (el) => el.click())
    await until(() => page.$('.overlay .dialog'), 'comment dialog opened for old line 41')
    const oldDlgTitle = await page.$eval('.overlay .dialog h3', (el) => el.textContent.trim())
    await page.type('.overlay .dialog textarea', 'Review note on old line 41')
    await page.$eval('.overlay .dialog button[type="submit"]', (b) => b.click())
    await until(() => page.evaluate(() => !document.querySelector('.overlay .dialog')), 'old line 41 dialog closed')
    await until(() => postedComments.length > commentsBeforeOld, 'old line 41 comment posted')
    const oldDelComment = postedComments[postedComments.length - 1]

    const commentsBeforeOldCtx = postedComments.length
    await page.$eval('.sheet .cmp-side.old .cmp-line.commentable.ctx[data-n="42"]', (el) => el.click())
    await until(() => page.$('.overlay .dialog'), 'comment dialog opened for old ctx line 42')
    await page.type('.overlay .dialog textarea', 'Review note on old ctx 42')
    await page.$eval('.overlay .dialog button[type="submit"]', (b) => b.click())
    await until(() => page.evaluate(() => !document.querySelector('.overlay .dialog')), 'old ctx line 42 dialog closed')
    await until(() => postedComments.length > commentsBeforeOldCtx, 'old ctx line 42 comment posted')
    const oldCtxComment = postedComments[postedComments.length - 1]
    check(
      oldDlgTitle === 'Comment on f01.txt:41' &&
        eq(oldDelComment, { path: 'f01.txt', side: 'old', line: 41, body: 'Review note on old line 41' }) &&
        eq(oldCtxComment, { path: 'f01.txt', side: 'old', line: 42, body: 'Review note on old ctx 42' }),
      '4.3: clicking old lines in left column posts side old with old line numbers',
      JSON.stringify({ oldDlgTitle, oldDelComment, oldCtxComment })
    )

    // 4.3.6: Keyboard accessibility (role, tabindex, aria-label, Enter and Space activation)
    const a11yInfo = await page.evaluate(() => {
      const newRow = document.querySelector('.sheet .cmp-side.new .cmp-line.commentable[data-n="41"]')
      const oldRow = document.querySelector('.sheet .cmp-side.old .cmp-line.commentable[data-n="41"]')
      const fillRow = document.querySelector('.sheet .cmp-side.old .cmp-line.fill')
      return {
        newRole: newRow?.getAttribute('role'),
        newTab: newRow?.getAttribute('tabindex'),
        newLabel: newRow?.getAttribute('aria-label'),
        oldLabel: oldRow?.getAttribute('aria-label'),
        fillCommentable: fillRow?.classList.contains('commentable') || false,
        fillRole: fillRow?.getAttribute('role'),
        fillTab: fillRow?.getAttribute('tabindex')
      }
    })
    await page.$eval('.sheet .cmp-side.new .cmp-line.commentable[data-n="41"]', (el) => el.focus())
    await page.keyboard.press('Enter')
    await until(() => page.$('.overlay .dialog'), 'Enter opened comment dialog on focused line')
    const enterTitle = await page.$eval('.overlay .dialog h3', (el) => el.textContent.trim())
    await page.keyboard.press('Escape')
    await until(() => page.evaluate(() => !document.querySelector('.overlay .dialog')), 'Escape closed Enter dialog')
    const enterFocusRestored = await until(
      () => page.evaluate(() => !!document.activeElement?.matches('.sheet .cmp-side.new .cmp-line.commentable[data-n="41"]')),
      'focus restored to new line 41 after Escape',
      2000
    ).catch(() => false)

    await page.$eval('.sheet .cmp-side.old .cmp-line.commentable[data-n="41"]', (el) => el.focus())
    await page.keyboard.press('Space')
    await until(() => page.$('.overlay .dialog'), 'Space opened comment dialog on focused line')
    const spaceTitle = await page.$eval('.overlay .dialog h3', (el) => el.textContent.trim())
    await page.keyboard.press('Escape')
    await until(() => page.evaluate(() => !document.querySelector('.overlay .dialog')), 'Escape closed Space dialog')
    const spaceFocusRestored = await until(
      () => page.evaluate(() => !!document.activeElement?.matches('.sheet .cmp-side.old .cmp-line.commentable[data-n="41"]')),
      'focus restored to old line 41 after Escape',
      2000
    ).catch(() => false)
    check(
      a11yInfo.newRole === 'button' &&
        a11yInfo.newTab === '0' &&
        a11yInfo.newLabel === 'Comment on new line 41: f01 new line 41' &&
        a11yInfo.oldLabel === 'Comment on old line 41: f01 line 41' &&
        !a11yInfo.fillCommentable &&
        a11yInfo.fillRole === null &&
        a11yInfo.fillTab === null &&
        enterTitle === 'Comment on f01.txt:41' &&
        spaceTitle === 'Comment on f01.txt:41' &&
        enterFocusRestored &&
        spaceFocusRestored,
      '4.3: commentable Compare lines expose button semantics with line text, open dialog on Enter/Space, and restore focus on dismiss',
      JSON.stringify({ a11yInfo, enterTitle, spaceTitle, enterFocusRestored, spaceFocusRestored })
    )

    // 4.3.7: Open a .cmp-fold bar, click a revealed line, refuse reviews.lineComment -> refusal toast shown and panes stay intact
    await page.evaluate(() => document.querySelectorAll('#toasts .toast').forEach((t) => t.remove()))
    const foldsBeforeOpen = await page.$$eval('.sheet .cmp-fold', (bs) => bs.length)
    await page.$eval('.sheet .cmp-fold', (b) => b.click())
    await until(() => page.$('.sheet .cmp-side.new .cmp-line.commentable[data-n="10"]'), 'revealed line 10 rendered after opening fold bar')
    commentRefusal = 'Line 10 is outside the diff hunks'
    await page.$eval('.sheet .cmp-side.new .cmp-line.commentable[data-n="10"]', (el) => el.click())
    await until(() => page.$('.overlay .dialog'), 'comment dialog opened for revealed line 10')
    const revealedDlgTitle = await page.$eval('.overlay .dialog h3', (el) => el.textContent.trim())
    await page.type('.overlay .dialog textarea', 'Comment on revealed line')
    await page.$eval('.overlay .dialog button[type="submit"]', (b) => b.click())
    await until(() => page.$('#toasts .toast.error'), 'refusal error toast shown')
    const refusalCheck = await page.evaluate(() => ({
      toast: document.querySelector('#toasts .toast.error')?.textContent.trim() || '',
      revealedStillThere: !!document.querySelector('.sheet .cmp-side.new .cmp-line.commentable[data-n="10"]'),
      foldsNow: document.querySelectorAll('.sheet .cmp-fold').length
    }))
    commentRefusal = null
    check(
      revealedDlgTitle === 'Comment on f01.txt:10' &&
        refusalCheck.toast.includes('Line 10 is outside the diff hunks') &&
        refusalCheck.revealedStillThere &&
        refusalCheck.foldsNow === foldsBeforeOpen - 1,
      '4.3: commenting on a revealed folded line handles refusal toast while keeping unfolded panes intact',
      JSON.stringify({ revealedDlgTitle, foldsBeforeOpen, refusalCheck })
    )

    // 4.3.8: GitLab-form MR (no index lines, head.pinned: true): changed loads whole, new/deleted/renamed ask nothing
    const reqBeforeGl = requests.length
    await openMrDiff('GitLab MR (4 kinds)')
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'GitLab changed file loaded whole')
    const glChangedState = await page.evaluate(() => ({
      listPaths: [...document.querySelectorAll('.sheet .cmp-list .cmp-file')].map((r) => r.dataset.path),
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || ''
    }))
    const reqAfterGlChanged = requests.length
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="gl_new.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-side.old.empty-side'), 'GitLab new file rendered')
    const glNewState = await page.evaluate(() => ({
      emptyOld: !!document.querySelector('.sheet .cmp-side.old.empty-side'),
      addLines: document.querySelectorAll('.sheet .cmp-side.new .cmp-line.add').length,
      folds: document.querySelectorAll('.sheet .cmp-fold').length
    }))
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="gl_del.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-side.new.empty-side'), 'GitLab deleted file rendered')
    const glDelState = await page.evaluate(() => ({
      emptyNew: !!document.querySelector('.sheet .cmp-side.new.empty-side'),
      delLines: document.querySelectorAll('.sheet .cmp-side.old .cmp-line.del').length,
      folds: document.querySelectorAll('.sheet .cmp-fold').length
    }))
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="gl_renamed.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-paths'), 'GitLab renamed file rendered')
    const glRenState = await page.evaluate(() => ({
      oldPath: document.querySelector('.sheet .cmp-path.old')?.textContent.trim() || '',
      newPath: document.querySelector('.sheet .cmp-path.new')?.textContent.trim() || '',
      note: document.querySelector('.sheet .cmp-panes .dv-note')?.textContent.trim() || ''
    }))
    const glReqsAll = reviewFileTextReqsSince(reqBeforeGl).map((r) => r.input?.path)
    const glReqsAfterChanged = reviewFileTextReqsSince(reqAfterGlChanged)
    check(
      eq(glChangedState.listPaths, ['gl_changed.txt', 'gl_new.txt', 'gl_del.txt', 'gl_renamed.txt']) &&
        glChangedState.folds === 2 &&
        !glChangedState.note &&
        glNewState.emptyOld &&
        glNewState.addLines === 3 &&
        glNewState.folds === 0 &&
        glDelState.emptyNew &&
        glDelState.delLines === 3 &&
        glDelState.folds === 0 &&
        glRenState.oldPath === 'gl_old.txt' &&
        glRenState.newPath === 'gl_renamed.txt' &&
        /renamed/i.test(glRenState.note) &&
        eq(glReqsAll, ['gl_changed.txt']) &&
        glReqsAfterChanged.length === 0,
      '4.3: GitLab MR (pinned, no index lines) loads changed file whole and draws new, deleted, and renamed files with zero extra requests',
      JSON.stringify({ glChangedState, glNewState, glDelState, glRenState, glReqsAll })
    )

    const normalDiff = overrides['reviews.diff']
    const normalText = overrides['reviews.fileText']
    const collapsed = ['gl_changed.txt', 'gl_new.txt']
    overrides['reviews.diff'] = async (input) => ({
      ...await normalDiff(input),
      diff: 'diff --git a/gl_changed.txt b/gl_changed.txt\n--- a/gl_changed.txt\n+++ b/gl_changed.txt\n',
      cutFiles: collapsed, collapsedFiles: collapsed, diffRefs: { head_sha: '2'.repeat(40), base_sha: 'b'.repeat(40), start_sha: 'a'.repeat(40) }
    })
    let releaseText
    const pendingText = new Promise((resolve) => { releaseText = resolve })
    overrides['reviews.fileText'] = async (input) => { await pendingText; return normalText(input) }
    let patchCalls = 0
    overrides['reviews.filePatch'] = async ({ path }) => {
      if (++patchCalls === 1) throw new Error('Temporary error')
      return { diff: path === 'gl_changed.txt' ? glChanged.diff : gl4Diff.slice(gl4Diff.indexOf('diff --git a/gl_new.txt'), gl4Diff.indexOf('diff --git a/gl_del.txt')) }
    }
    await openMrDiff('GitLab MR (4 kinds)')
    await until(() => page.$('.sheet .cmp-note button'), 'failed patch offers retry')
    await page.click('.sheet .cmp-note button')
    await until(() => page.$('.sheet .cmp-side.new .cmp-line.add'), 'recovered hunk visible before file text')
    check(await page.evaluate(() => !!document.querySelector('.sheet .cmp-panes [role="status"]') && !document.querySelector('.sheet .cmp-fold')), 'show available changes while whole file is pending')
    await page.click('.sheet .cmp-file[data-path="gl_new.txt"]')
    await until(() => page.$('.sheet .cmp-side.old.empty-side'), 'collapsed new file recovered')
    check(!!await page.$('.sheet .cmp-file.sel .dv-new'), 'a recovered stub gains the new file badge')
    releaseText()
    await sleep(100)
    check(await page.$$eval('.sheet .cmp-side.new .cmp-line.add', (rows) => rows.length === 3) &&
      await page.$eval('.sheet .cmp-file.sel .dv-count', (el) => el.textContent.includes('+3')), 'late whole file cannot replace a new selection and counts reflect recovered patch')
    await page.click('.sheet .cmp-file[data-path="gl_changed.txt"]')
    await until(() => page.$('.sheet .cmp-fold'), 'recovered modified file shown whole on return')
    check(patchCalls === 3, 'recovered files do not request their patch again')
    overrides['reviews.filePatch'] = async ({ path }) => path === 'gl_new.txt' ? { tooLarge: true } : { changed: true }
    await openMrDiff('GitLab MR (4 kinds)')
    await until(() => page.$('.sheet .cmp-note'), 'changed revision note')
    check(await page.$eval('.sheet .cmp-note', (el) => /refresh/i.test(el.textContent) && !el.querySelector('button')), 'stale patches require a refresh instead of retry')
    await page.click('.sheet .cmp-file[data-path="gl_new.txt"]')
    await until(() => page.$('.sheet .cmp-note'), 'oversized response note')
    check(await page.$eval('.sheet .cmp-note', (el) => /cut/i.test(el.textContent) && !el.querySelector('button')), 'oversized patches keep the cut note without retry')
    collapsed.push('gl_del.txt')
    overrides['reviews.filePatch'] = async ({ path }) => ({
      diff: path === 'gl_del.txt' ? gl4Diff.slice(gl4Diff.indexOf('diff --git a/gl_del.txt'), gl4Diff.indexOf('diff --git a/gl_old.txt')) : gl4Diff.slice(gl4Diff.indexOf('diff --git a/gl_new.txt'))
    })
    await openMrDiff('GitLab MR (4 kinds)')
    await until(() => page.$('.sheet .cmp-note'), 'mismatched patch fallback')
    check(await page.$eval('.sheet .cmp-note', (el) => /cut/i.test(el.textContent) && !el.querySelector('button')), 'wrong-path patch stays cut without retry')
    await page.click('.sheet .cmp-file[data-path="gl_del.txt"]')
    await until(() => page.$('.sheet .cmp-file.sel .dv-deleted'), 'deleted stub recovered')
    check(!await page.$('.sheet .dv-open-slot button'), 'a recovered deletion hides Open file')
    overrides['reviews.diff'] = normalDiff
    const waitForFocus = new Promise((resolve) => { releaseText = resolve })
    overrides['reviews.fileText'] = async (input) => { await waitForFocus; return normalText(input) }
    await openMrDiff('GitLab MR (4 kinds)')
    const previewLine = '.sheet .cmp-side.new .cmp-line.add'
    await until(() => page.$(previewLine), 'modified file preview before content arrives')
    await page.focus(previewLine)
    releaseText()
    await until(() => page.$('.sheet .cmp-fold'), 'whole file replaced preview')
    check(await page.$eval(previewLine, (el) => document.activeElement === el), 'keyboard focus stays on the same line after whole file arrives')
    overrides['reviews.fileText'] = async () => { throw new Error('Request timed out') }
    await openMrDiff('GitLab MR (4 kinds)')
    await until(() => page.$('.sheet .cmp-note button'), 'transient whole file failure offers retry')
    overrides['reviews.fileText'] = normalText
    await page.click('.sheet .cmp-note button')
    await until(() => page.$('.sheet .cmp-fold'), 'retry of transient whole file failure succeeds')
    delete overrides['reviews.filePatch']

    // 4.3.9: Mismatched id and unpinned file with no index line -> refresh note + hunks only
    fbConfig = {
      diff: [fb1.diff, fbNoIdx.diff].join('\n') + '\n',
      cut: false,
      cutFiles: [],
      head: { sha: '3'.repeat(40), repo: 'acme/app', pinned: false },
      badIdFor: 'c1.txt',
      failFor: null
    }
    await openMrDiff('Fallback GitHub PR')
    await until(() => page.$('.sheet .cmp-note'), 'mismatched id refresh note rendered')
    const mismatchState = await page.evaluate(() => ({
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || '',
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      hasHunkLine: !!document.querySelector('.sheet .cmp-side.new .cmp-line[data-n="42"]'),
      hasOutsideLine: !!document.querySelector('.sheet .cmp-side.new .cmp-line[data-n="2"]')
    }))
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="noindex.txt"]', (el) => el.click())
    await until(
      () => page.evaluate(() => !!document.querySelector('.sheet .cmp-note') && !!document.querySelector('.sheet .cmp-panes')?.textContent.includes('ni new line 42')),
      'unpinned no-index refresh note rendered'
    )
    const noIdxState = await page.evaluate(() => ({
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || '',
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      hasHunkLine: !!document.querySelector('.sheet .cmp-side.new .cmp-line[data-n="42"]'),
      hasOutsideLine: !!document.querySelector('.sheet .cmp-side.new .cmp-line[data-n="2"]')
    }))
    check(
      /refresh/i.test(mismatchState.note) &&
        mismatchState.folds === 0 &&
        mismatchState.hasHunkLine &&
        !mismatchState.hasOutsideLine &&
        /refresh/i.test(noIdxState.note) &&
        noIdxState.folds === 0 &&
        noIdxState.hasHunkLine &&
        !noIdxState.hasOutsideLine,
      '4.3: mismatched id and unpinned file with no index line fall back to hunks with refresh note',
      JSON.stringify({ mismatchState, noIdxState })
    )

    // 4.3.10: head: null -> zero reviews.fileText requests and note explains missing commit
    fbConfig = {
      diff: fbThreeDiff,
      cut: false,
      cutFiles: [],
      head: null,
      badIdFor: null,
      failFor: null
    }
    const reqBeforeHeadNull = requests.length
    await openMrDiff('Fallback GitHub PR')
    await until(() => page.$('.sheet .cmp-note'), 'head null fallback note rendered')
    const headNullState = await page.evaluate(() => ({
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || '',
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      hasHunkLine: !!document.querySelector('.sheet .cmp-side.new .cmp-line[data-n="42"]')
    }))
    const headNullReqs = reviewFileTextReqsSince(reqBeforeHeadNull)
    check(!await page.$('.sheet .cmp-note button'), 'a missing revision cannot be retried')
    check(
      headNullReqs.length === 0 &&
        headNullState.folds === 0 &&
        headNullState.hasHunkLine &&
        headNullState.note.includes('the service did not say which commit this diff ends at'),
      '4.3: head null falls back to hunks with missing-commit note and sends zero reviews.fileText requests',
      JSON.stringify({ headNullState, headNullReqs })
    )

    // 4.3.11: Single-file reviews.fileText failure shows failure reason for that file while other files still load whole
    fbConfig = {
      diff: fbThreeDiff,
      cut: false,
      cutFiles: [],
      head: { sha: '3'.repeat(40), repo: 'acme/app', pinned: false },
      badIdFor: null,
      failFor: 'c2.txt'
    }
    await openMrDiff('Fallback GitHub PR')
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'c1.txt loaded whole before single-file error')
    const c1Ok = await page.evaluate(() => ({
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || ''
    }))
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="c2.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-note'), 'c2.txt failure note rendered')
    check(!await page.$('.sheet .cmp-note button'), 'a missing file cannot be retried')
    const c2Fail = await page.evaluate(() => ({
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || '',
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      hasHunkLine: !!document.querySelector('.sheet .cmp-side.new .cmp-line[data-n="42"]')
    }))
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="c3.txt"]', (el) => el.click())
    await until(
      () => page.evaluate(() => !!document.querySelector('.sheet .cmp-fold') && !!document.querySelector('.sheet .cmp-panes')?.textContent.includes('c3 new line 42')),
      'c3.txt loaded whole after c2.txt failure'
    )
    const c3Ok = await page.evaluate(() => ({
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || ''
    }))
    check(
      c1Ok.folds === 2 &&
        !c1Ok.note &&
        c2Fail.note.includes('HTTP 404 Not Found') &&
        c2Fail.folds === 0 &&
        c2Fail.hasHunkLine &&
        c3Ok.folds === 2 &&
        !c3Ok.note,
      '4.3: single-file reviews.fileText error shows failure reason while surrounding files still load whole',
      JSON.stringify({ c1Ok, c2Fail, c3Ok })
    )

    // 4.3.12: cut: true marks the last file with cut note while earlier files load whole
    fbConfig = {
      diff: fbThreeDiff,
      cut: true,
      cutFiles: [],
      head: { sha: '3'.repeat(40), repo: 'acme/app', pinned: false },
      badIdFor: null,
      failFor: null
    }
    await openMrDiff('Fallback GitHub PR')
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'c1.txt loaded whole when cut is true')
    const reqBeforeCutLast = requests.length
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="c3.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-note'), 'cut note shown on last file')
    const cutLastState = await page.evaluate(() => ({
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || '',
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      hasHunkLine: !!document.querySelector('.sheet .cmp-side.new .cmp-line[data-n="42"]')
    }))
    const cutLastReqs = reviewFileTextReqsSince(reqBeforeCutLast)
    check(
      /cut/i.test(cutLastState.note) && cutLastState.folds === 0 && cutLastState.hasHunkLine && cutLastReqs.length === 0,
      '4.3: cut true shows cut note and hunks on the last file with zero reviews.fileText requests while earlier files load whole',
      JSON.stringify({ cutLastState, cutLastReqs })
    )

    // 4.3.13: cutFiles with an in-diff path and a missing path not in the diff text -> both show cut note while surrounding files load whole
    fbConfig = {
      diff: fbThreeDiff,
      cut: false,
      cutFiles: ['c2.txt', 'omitted.txt'],
      head: { sha: '3'.repeat(40), repo: 'acme/app', pinned: false },
      badIdFor: null,
      failFor: null
    }
    await openMrDiff('Fallback GitHub PR')
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'c1.txt loaded whole with cutFiles set')
    const cutListPaths = await page.$$eval('.sheet .cmp-list .cmp-file', (rs) => rs.map((r) => r.dataset.path))
    const reqBeforeCutInDiff = requests.length
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="c2.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-note'), 'cutFiles in-diff c2.txt shows cut note')
    const cutInDiffState = await page.evaluate(() => ({
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || '',
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      hasHunkLine: !!document.querySelector('.sheet .cmp-side.new .cmp-line[data-n="42"]')
    }))
    const cutInDiffReqs = reviewFileTextReqsSince(reqBeforeCutInDiff)

    await page.$eval('.sheet .cmp-list .cmp-file[data-path="c3.txt"]', (el) => el.click())
    await until(
      () => page.evaluate(() => !!document.querySelector('.sheet .cmp-fold') && !!document.querySelector('.sheet .cmp-panes')?.textContent.includes('c3 new line 42')),
      'c3.txt surrounding cutFiles still loads whole'
    )
    const cutSurroundOk = await page.evaluate(() => ({
      folds: document.querySelectorAll('.sheet .cmp-fold').length,
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || ''
    }))

    const reqBeforeOmitted = requests.length
    await page.$eval('.sheet .cmp-list .cmp-file[data-path="omitted.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-note'), 'cutFiles omitted.txt shows cut note')
    const omittedState = await page.evaluate(() => ({
      note: document.querySelector('.sheet .cmp-note')?.textContent.trim() || '',
      folds: document.querySelectorAll('.sheet .cmp-fold').length
    }))
    const omittedReqs = reviewFileTextReqsSince(reqBeforeOmitted)
    await closeSheets()
    delete overrides['reviews.list']
    delete overrides['reviews.detail']
    delete overrides['reviews.diff']
    delete overrides['reviews.fileText']
    delete overrides['reviews.lineComment']
    check(
      eq(cutListPaths, ['c1.txt', 'c2.txt', 'c3.txt', 'omitted.txt']) &&
        /cut/i.test(cutInDiffState.note) &&
        cutInDiffState.folds === 0 &&
        cutInDiffState.hasHunkLine &&
        cutInDiffReqs.length === 0 &&
        cutSurroundOk.folds === 2 &&
        !cutSurroundOk.note &&
        /cut/i.test(omittedState.note) &&
        omittedState.folds === 0 &&
        omittedReqs.length === 0,
      '4.3: cutFiles marks both in-diff and omitted paths with cut note while surrounding files load whole',
      JSON.stringify({ cutListPaths, cutInDiffState, cutInDiffReqs, cutSurroundOk, omittedState, omittedReqs })
    )

    // 4.3.14: In a stash diff (no onLine), clicking a .cmp-line opens no dialog and lines have no commentable semantics
    await openTab('Stash')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Primary stash'))), 'Primary stash listed for no-onLine check')
    await clickText('.changes-list .item', 'Primary stash')
    await until(() => page.$('.dv.cmp .cmp-side.new .cmp-line[data-n="3"]'), 'Primary stash rendered in Compare')
    const stashLineMeta = await page.evaluate(() => {
      const row = document.querySelector('.dv.cmp .cmp-side.new .cmp-line[data-n="3"]')
      return {
        commentable: row?.classList.contains('commentable') || false,
        role: row?.getAttribute('role'),
        tabindex: row?.getAttribute('tabindex')
      }
    })
    await page.$eval('.dv.cmp .cmp-side.new .cmp-line[data-n="3"]', (el) => el.click())
    await sleep(100)
    const stashDialogOpened = await page.evaluate(() => !!document.querySelector('.overlay .dialog'))
    check(
      !stashLineMeta.commentable && stashLineMeta.role === null && stashLineMeta.tabindex === null && !stashDialogOpened,
      '4.3: stash diff (no onLine) has no commentable line attributes and clicking a line opens no dialog',
      JSON.stringify({ stashLineMeta, stashDialogOpened })
    )

    // ---- Task 5.1: Change arrows, Wrap and Open file ----
    const ntBase = Array.from({ length: 500 }, (_, i) => `nt ${i + 1}`)
    const nsBase = Array.from({ length: 10 }, (_, i) => `ns ${i + 1}`)
    const wtBase = Array.from({ length: 60 }, (_, i) => {
      if (i === 4) return `prefix_${'a'.repeat(130)}_old_word_${'b'.repeat(130)}`
      if (i === 5) return 'short old'
      if (i === 49) return 'wrap line 50 old'
      return `wrap line ${i + 1}`
    })
    write('nav_tall.txt', ntBase.join('\n') + '\n')
    write('nav_short.txt', nsBase.join('\n') + '\n')
    write('wrap_test.txt', wtBase.join('\n') + '\n')
    write('p5_deleted.txt', 'del p5 1\ndel p5 2\ndel p5 3\n')
    g('add', '--', 'nav_tall.txt', 'nav_short.txt', 'wrap_test.txt', 'p5_deleted.txt')
    g('commit', '-qm', 'Phase 5 fixtures')

    // Phase5 stash:
    // - nav_tall.txt: removal-only change at line 10 (old lines 10..34) and addition-only change at line 400 (new lines 400..444), with folded bar between them
    // - nav_short.txt: 10-line file (fits whole in viewport) with changes at lines 2 and 8
    // - wrap_test.txt: 60-line file with long changed lines at lines 5-6 (word mark + asymmetric length), folded bar, and second change at line 50
    // - p5_deleted.txt: deleted file
    const ntMod = [...ntBase.slice(0, 9), ...ntBase.slice(34)]
    ntMod.splice(399, 0, ...Array.from({ length: 45 }, (_, i) => `nt_add ${i + 1}`))
    write('nav_tall.txt', ntMod.join('\n') + '\n')
    write(
      'nav_short.txt',
      nsBase.map((l, i) => (i === 1 ? 'ns 2 changed' : i === 7 ? 'ns 8 changed' : l)).join('\n') + '\n'
    )
    write(
      'wrap_test.txt',
      wtBase.map((l, i) => {
        if (i === 4) return `prefix_${'a'.repeat(130)}_new_word_${'b'.repeat(130)}`
        if (i === 5) return `long_only_new_${'z'.repeat(280)}`
        if (i === 49) return 'wrap line 50 new'
        return l
      }).join('\n') + '\n'
    )
    rmSync(path.join(repo, 'p5_deleted.txt'))
    g('stash', 'push', '-u', '-m', 'Phase5 stash')

    // Unstaged one-file change for Changes tab "Open file" check
    write('work.txt', Array.from({ length: 60 }, (_, i) => (i === 9 ? 'w10 p5 changed' : `w${i + 1}`)).join('\n') + '\n')

    const openedFiles = []
    overrides['file.open'] = async (input) => {
      openedFiles.push({ repo: input?.repo, file: input?.file })
      return { opened: true }
    }

    const getVisibleChangeBtns = (scope = '') =>
      page.evaluate((sc) => {
        const bar = document.querySelector(`${sc} .dv-bar`.trim())
        if (!bar) return []
        const isRendered = (b) => {
          if (!b || b.hidden) return false
          if (typeof b.checkVisibility === 'function' ? !b.checkVisibility() : b.offsetParent === null) return false
          const r = b.getBoundingClientRect()
          return r.width > 0 && r.height > 0
        }
        return [...bar.querySelectorAll('button')]
          .filter(isRendered)
          .map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim())
          .filter((name) => name === 'Previous change' || name === 'Next change')
      }, scope)

    const getChangeBtnsState = (scope = '') =>
      page.evaluate((sc) => {
        const bar = document.querySelector(`${sc} .dv-bar`.trim())
        if (!bar) return []
        const isRendered = (b) => {
          if (!b || b.hidden) return false
          if (typeof b.checkVisibility === 'function' ? !b.checkVisibility() : b.offsetParent === null) return false
          const r = b.getBoundingClientRect()
          return r.width > 0 && r.height > 0
        }
        return [...bar.querySelectorAll('button')]
          .filter(isRendered)
          .map((b) => ({ name: (b.getAttribute('aria-label') || b.textContent || '').trim(), disabled: !!b.disabled }))
          .filter((x) => x.name === 'Previous change' || x.name === 'Next change')
      }, scope)

    const clickChangeBtn = (label, scope = '') =>
      page.evaluate(async (lbl, sc) => {
        const bar = document.querySelector(`${sc} .dv-bar`.trim())
        if (!bar) return false
        const isRendered = (b) => {
          if (!b || b.hidden) return false
          if (typeof b.checkVisibility === 'function' ? !b.checkVisibility() : b.offsetParent === null) return false
          const r = b.getBoundingClientRect()
          return r.width > 0 && r.height > 0
        }
        const btn = [...bar.querySelectorAll('button')].find(
          (b) => isRendered(b) && ((b.getAttribute('aria-label') || b.textContent || '').trim() === lbl)
        )
        if (!btn) return false
        btn.click()
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        return true
      }, label, scope)

    const getOpenFileBtn = (scope = '') =>
      page.evaluate((sc) => {
        const bar = document.querySelector(`${sc} .dv-bar`.trim())
        if (!bar) return null
        const isRendered = (b) => {
          if (!b || b.hidden) return false
          if (typeof b.checkVisibility === 'function' ? !b.checkVisibility() : b.offsetParent === null) return false
          const r = b.getBoundingClientRect()
          return r.width > 0 && r.height > 0
        }
        const btn = [...bar.querySelectorAll('button')].find(
          (b) => isRendered(b) && b.textContent.trim() === 'Open file'
        )
        return btn ? { title: btn.title || '', text: btn.textContent.trim() } : null
      }, scope)

    const clickOpenFileBtn = (scope = '') =>
      page.evaluate((sc) => {
        const bar = document.querySelector(`${sc} .dv-bar`.trim())
        if (!bar) return false
        const isRendered = (b) => {
          if (!b || b.hidden) return false
          if (typeof b.checkVisibility === 'function' ? !b.checkVisibility() : b.offsetParent === null) return false
          const r = b.getBoundingClientRect()
          return r.width > 0 && r.height > 0
        }
        const btn = [...bar.querySelectorAll('button')].find(
          (b) => isRendered(b) && b.textContent.trim() === 'Open file'
        )
        if (!btn) return false
        btn.click()
        return true
      }, scope)

    const readNavState = (scope = '') =>
      page.evaluate((sc) => {
        const root = sc ? document.querySelector(sc) : document
        const panes = root?.querySelector('.cmp-panes')
        if (!panes) return null
        const pr = panes.getBoundingClientRect()
        const inView = (el) => {
          if (!el) return false
          const r = el.getBoundingClientRect()
          return r.top >= pr.top - 2 && r.bottom <= pr.bottom + 2
        }
        const del10 = panes.querySelector('.cmp-line.del[data-n="10"]')
        const add400 = panes.querySelector('.cmp-line.add[data-n="400"]')
        const del2 = panes.querySelector('.cmp-line.del[data-n="2"]')
        const add2 = panes.querySelector('.cmp-line.add[data-n="2"]')
        const del8 = panes.querySelector('.cmp-line.del[data-n="8"]')
        const add8 = panes.querySelector('.cmp-line.add[data-n="8"]')
        const del5 = panes.querySelector('.cmp-line.del[data-n="5"]')
        const add50 = panes.querySelector('.cmp-line.add[data-n="50"]')
        return {
          selPath: root.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path || '',
          scrollTop: Math.round(panes.scrollTop),
          scrollHeight: panes.scrollHeight,
          clientHeight: panes.clientHeight,
          folds: panes.querySelectorAll('.cmp-fold').length,
          curCount: panes.querySelectorAll('.cmp-line.cmp-cur').length,
          line10Cur: !!del10?.classList.contains('cmp-cur'),
          line400Cur: !!add400?.classList.contains('cmp-cur'),
          line10InView: inView(del10),
          line400InView: inView(add400),
          line2Cur: !!(del2?.classList.contains('cmp-cur') || add2?.classList.contains('cmp-cur')),
          line8Cur: !!(del8?.classList.contains('cmp-cur') || add8?.classList.contains('cmp-cur')),
          line5Cur: !!del5?.classList.contains('cmp-cur'),
          line50Cur: !!add50?.classList.contains('cmp-cur')
        }
      }, scope)

    await refreshUI()
    await openTab('Stash')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Phase5 stash'))), 'Phase5 stash listed')
    await clickText('.changes-list .item', 'Phase5 stash')
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 4 && r.some((x) => x.dataset.path === 'nav_tall.txt')), 'Phase5 stash 4 files in Compare')

    // 5.1.1: Previous change and Next change arrow buttons exist in Compare and not in Unified or Split
    const cmpArrows = await getVisibleChangeBtns()
    await clickText('.dv-bar .segmented button', 'Unified')
    await until(() => page.$('.dv .l'), 'Phase5 stash switched to Unified')
    const uniArrows = await getVisibleChangeBtns()
    await clickText('.dv-bar .segmented button', 'Split')
    await until(() => page.$('.dv .ds'), 'Phase5 stash switched to Split')
    const splitArrows = await getVisibleChangeBtns()
    await clickText('.dv-bar .segmented button', 'Compare')
    await until(() => page.$('.dv.cmp .cmp-list'), 'Phase5 stash returned to Compare')
    const cmpArrowsBack = await getVisibleChangeBtns()
    check(
      eq(cmpArrows, ['Previous change', 'Next change']) &&
        uniArrows.length === 0 &&
        splitArrows.length === 0 &&
        eq(cmpArrowsBack, ['Previous change', 'Next change']),
      '5.1: Previous change and Next change buttons appear in Compare and not in Unified or Split',
      JSON.stringify({ cmpArrows, uniArrows, splitArrows, cmpArrowsBack })
    )

    // 5.1.2: Tall file (removal-only at line 10, addition-only at line 400, folded bar between them)
    await pickByPath('nav_tall.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'nav_tall.txt' && document.querySelectorAll('.cmp-fold').length === 2),
      'nav_tall.txt rendered with 2 folded bars'
    )
    await page.evaluate(async () => {
      const panes = document.querySelector('.cmp-panes')
      panes.scrollTop = 0
      panes.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    const tallBefore = await readNavState()
    const clickedNext1 = await clickChangeBtn('Next change')
    const tallNext1 = await readNavState()
    const clickedNext2 = await clickChangeBtn('Next change')
    const tallNext2 = await readNavState()
    const clickedNext3 = await clickChangeBtn('Next change')
    const tallNext3 = await readNavState()
    const clickedPrev1 = await clickChangeBtn('Previous change')
    const tallPrev1 = await readNavState()
    const clickedPrev2 = await clickChangeBtn('Previous change')
    const tallPrev2 = await readNavState()

    // Scroll by hand strictly below the removal-only change at line 10 (past old line 34)
    const manualScrollInfo = await page.evaluate(async () => {
      const panes = document.querySelector('.cmp-panes')
      const del10 = panes.querySelector('.cmp-line.del[data-n="10"]')
      const del34 = panes.querySelector('.cmp-line.del[data-n="34"]')
      const add400 = panes.querySelector('.cmp-line.add[data-n="400"]')
      const pr = panes.getBoundingClientRect()
      const target = Math.ceil(panes.scrollTop + (del34.getBoundingClientRect().bottom - pr.top) + 12)
      panes.scrollTop = target
      panes.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const pr2 = panes.getBoundingClientRect()
      return {
        scrollTop: Math.round(panes.scrollTop),
        del10AboveTop: del10.getBoundingClientRect().bottom < pr2.top,
        del34AboveTop: del34.getBoundingClientRect().bottom < pr2.top,
        add400BelowTop: add400.getBoundingClientRect().top > pr2.top
      }
    })
    const clickedNextAfterManual = await clickChangeBtn('Next change')
    const tallAfterManual = await readNavState()

    // While on line 400 (curChangeIdx = 1), manually scroll back to scrollTop = 0 (above line 10):
    // Next MUST jump to line 10 (index stepping alone would stay at line 400).
    await page.evaluate(async () => {
      const panes = document.querySelector('.cmp-panes')
      panes.scrollTop = 0
      panes.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    const clickedNextFromTop = await clickChangeBtn('Next change')
    const tallAfterScrollToTop = await readNavState()

    // From line 10 (curChangeIdx = 0, positioned at JUMP_PAD = 40 px), manually scroll down 10 px
    // (line 10 is still below viewport top, inside JUMP_PAD): Next MUST advance to line 400 instead of snapping back to line 10.
    const smallScrollInfo = await page.evaluate(async () => {
      const panes = document.querySelector('.cmp-panes')
      const del10 = panes.querySelector('.cmp-line.del[data-n="10"]')
      panes.scrollTop = panes.scrollTop + 10
      panes.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const pr = panes.getBoundingClientRect()
      return {
        del10TopRel: Math.round(del10.getBoundingClientRect().top - pr.top)
      }
    })
    const clickedNextAfterSmallScroll = await clickChangeBtn('Next change')
    const tallAfterSmallScroll = await readNavState()
    // a 1 px scroll after a jump at 110% zoom (on-screen and CSS pixels differ): Next must still advance
    const zoomKey = (code, times) => page.evaluate((c, n) => { for (let i = 0; i < n; i++) window.dispatchEvent(new KeyboardEvent('keydown', { key: c === 'Equal' ? '=' : '0', code: c, ctrlKey: true, bubbles: true, cancelable: true })) }, code, times)
    await zoomKey('Equal', 1) // 1 → 1.1 (the step waits 200 ms for Orca's own zoom)
    await new Promise((r) => setTimeout(r, 600))
    await page.evaluate(async () => {
      const panes = document.querySelector('.cmp-panes')
      panes.scrollTop = 0
      panes.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    await clickChangeBtn('Next change')
    await page.evaluate(async () => {
      const panes = document.querySelector('.cmp-panes')
      panes.scrollTop = panes.scrollTop + 1
      panes.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    await clickChangeBtn('Next change')
    const zoomedSmallScroll = await readNavState()
    const zoomUsed = await page.evaluate(() => document.documentElement.style.zoom)
    await zoomKey('Digit0', 1)
    check(zoomUsed === '1.1' && zoomedSmallScroll?.line400Cur && !zoomedSmallScroll.line10Cur, '5.1: at 110% zoom a small scroll after a jump still lets Next advance', JSON.stringify({ zoomUsed, zoomedSmallScroll }))

    // Manually scroll strictly below line 10 (past old line 34, above line 400) and press Previous:
    // Previous MUST jump back to line 10 (last change above viewport top).
    const manualPrevInfo = await page.evaluate(async () => {
      const panes = document.querySelector('.cmp-panes')
      const del10 = panes.querySelector('.cmp-line.del[data-n="10"]')
      const del34 = panes.querySelector('.cmp-line.del[data-n="34"]')
      const add400 = panes.querySelector('.cmp-line.add[data-n="400"]')
      const pr = panes.getBoundingClientRect()
      const target = Math.ceil(panes.scrollTop + (del34.getBoundingClientRect().bottom - pr.top) + 12)
      panes.scrollTop = target
      panes.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const pr2 = panes.getBoundingClientRect()
      return {
        del10AboveTop: del10.getBoundingClientRect().bottom < pr2.top,
        add400BelowTop: add400.getBoundingClientRect().top > pr2.top
      }
    })
    const clickedPrevAfterManual = await clickChangeBtn('Previous change')
    const tallAfterManualPrev = await readNavState()

    check(
      clickedNext1 &&
        tallBefore.folds === 2 &&
        tallNext1.line10Cur &&
        !tallNext1.line400Cur &&
        tallNext1.line10InView &&
        tallNext1.folds === 2 &&
        tallNext1.selPath === 'nav_tall.txt' &&
        clickedNext2 &&
        tallNext2.line400Cur &&
        !tallNext2.line10Cur &&
        tallNext2.line400InView &&
        tallNext2.folds === 2 &&
        tallNext2.selPath === 'nav_tall.txt' &&
        clickedNext3 &&
        Math.abs(tallNext3.scrollTop - tallNext2.scrollTop) <= 1 &&
        tallNext3.line400Cur &&
        !tallNext3.line10Cur &&
        tallNext3.folds === 2 &&
        tallNext3.selPath === 'nav_tall.txt' &&
        clickedPrev1 &&
        tallPrev1.line10Cur &&
        !tallPrev1.line400Cur &&
        tallPrev1.line10InView &&
        tallPrev1.folds === 2 &&
        tallPrev1.selPath === 'nav_tall.txt' &&
        clickedPrev2 &&
        Math.abs(tallPrev2.scrollTop - tallPrev1.scrollTop) <= 1 &&
        tallPrev2.line10Cur &&
        !tallPrev2.line400Cur &&
        tallPrev2.folds === 2 &&
        tallPrev2.selPath === 'nav_tall.txt' &&
        manualScrollInfo.del10AboveTop &&
        manualScrollInfo.del34AboveTop &&
        manualScrollInfo.add400BelowTop &&
        clickedNextAfterManual &&
        tallAfterManual.line400Cur &&
        !tallAfterManual.line10Cur &&
        tallAfterManual.line400InView &&
        tallAfterManual.folds === 2 &&
        clickedNextFromTop &&
        tallAfterScrollToTop.line10Cur &&
        !tallAfterScrollToTop.line400Cur &&
        tallAfterScrollToTop.line10InView &&
        smallScrollInfo.del10TopRel > 1 &&
        smallScrollInfo.del10TopRel < 40 &&
        clickedNextAfterSmallScroll &&
        tallAfterSmallScroll.line400Cur &&
        !tallAfterSmallScroll.line10Cur &&
        tallAfterSmallScroll.line400InView &&
        manualPrevInfo.del10AboveTop &&
        manualPrevInfo.add400BelowTop &&
        clickedPrevAfterManual &&
        tallAfterManualPrev.line10Cur &&
        !tallAfterManualPrev.line400Cur &&
        tallAfterManualPrev.line10InView &&
        tallAfterManualPrev.folds === 2,
      '5.1: Next/Previous step across removal-only (line 10) and addition-only (line 400) changes without opening folds, stop at ends, and respect manual scroll',
      JSON.stringify({
        tallNext1,
        tallNext2,
        tallNext3,
        tallPrev1,
        tallPrev2,
        manualScrollInfo,
        tallAfterManual,
        tallAfterScrollToTop,
        smallScrollInfo,
        tallAfterSmallScroll,
        manualPrevInfo,
        tallAfterManualPrev
      })
    )

    // 5.1.3: Short file that fits whole in the viewport (scrollTop cannot move)
    await pickByPath('nav_short.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'nav_short.txt' && !!document.querySelector('.cmp-line.add[data-n="8"]')),
      'nav_short.txt rendered'
    )
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    const shortInit = await readNavState()
    const sN1 = await clickChangeBtn('Next change')
    const shortNext1 = await readNavState()
    const sN2 = await clickChangeBtn('Next change')
    const shortNext2 = await readNavState()
    const sN3 = await clickChangeBtn('Next change')
    const shortNext3 = await readNavState()
    const sP1 = await clickChangeBtn('Previous change')
    const shortPrev1 = await readNavState()
    const sP2 = await clickChangeBtn('Previous change')
    const shortPrev2 = await readNavState()
    check(
      shortInit.scrollHeight <= shortInit.clientHeight &&
        shortInit.scrollTop === 0 &&
        sN1 &&
        shortNext1.line2Cur &&
        !shortNext1.line8Cur &&
        sN2 &&
        shortNext2.line8Cur &&
        !shortNext2.line2Cur &&
        sN3 &&
        shortNext3.line8Cur &&
        !shortNext3.line2Cur &&
        shortNext3.selPath === 'nav_short.txt' &&
        sP1 &&
        shortPrev1.line2Cur &&
        !shortPrev1.line8Cur &&
        sP2 &&
        shortPrev2.line2Cur &&
        !shortPrev2.line8Cur &&
        shortPrev2.scrollTop === 0,
      '5.1: in a short file fitting whole in the viewport, Next/Previous advance and stop between changes even though scrollTop stays 0',
      JSON.stringify({ shortInit, shortNext1, shortNext2, shortNext3, shortPrev1, shortPrev2 })
    )

    // 5.1.4: Wrap ON in Compare (level wrapped pairs, word marks, fold open, arrows) and Wrap OFF restores sideways scroll
    await pickByPath('wrap_test.txt')
    await until(
      () => page.evaluate(() => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === 'wrap_test.txt' && document.querySelectorAll('.cmp-fold').length === 1),
      'wrap_test.txt rendered with 1 folded bar'
    )
    const measureWrappedPairs = (scope = '') =>
      page.evaluate((sc) => {
        const root = sc ? document.querySelector(sc) : document
        const panes = root?.querySelector('.cmp-panes')
        if (!panes) return null
        const blocks = [...panes.querySelectorAll('.cmp-block')]
        let pairCount = 0
        let maxTopDiff = 0
        let maxHeightDiff = 0
        let maxCellOverflow = 0
        for (const blk of blocks) {
          const oldSide = blk.querySelector(':scope > .cmp-side.old')
          const newSide = blk.querySelector(':scope > .cmp-side.new')
          let oldRows
          let newRows
          if (oldSide && newSide) {
            oldRows = [...oldSide.querySelectorAll('.cmp-line')]
            newRows = [...newSide.querySelectorAll('.cmp-line')]
          } else {
            const kids = [...blk.children].filter((el) => el.classList.contains('cmp-line'))
            oldRows = kids.filter((_, i) => i % 2 === 0)
            newRows = kids.filter((_, i) => i % 2 === 1)
          }
          const n = Math.min(oldRows.length, newRows.length)
          if (oldRows.length !== newRows.length) maxTopDiff = 999
          for (let i = 0; i < n; i++) {
            pairCount++
            const lr = oldRows[i].getBoundingClientRect()
            const rr = newRows[i].getBoundingClientRect()
            maxTopDiff = Math.max(maxTopDiff, Math.abs(lr.top - rr.top))
            maxHeightDiff = Math.max(maxHeightDiff, Math.abs(lr.height - rr.height))
            maxCellOverflow = Math.max(
              maxCellOverflow,
              oldRows[i].scrollWidth - oldRows[i].clientWidth,
              newRows[i].scrollWidth - newRows[i].clientWidth
            )
          }
        }
        const findSideLine = (side, n) =>
          panes.querySelector(`.cmp-side.${side} .cmp-line[data-n="${n}"]`) ||
          panes.querySelector(`.cmp-block > .cmp-line.${side}[data-n="${n}"]`)
        const old5 = findSideLine('old', 5)
        const new5 = findSideLine('new', 5)
        const old6 = findSideLine('old', 6)
        const new6 = findSideLine('new', 6)
        return {
          wrappedClass: !!root.querySelector('.dv.dv-wrapped'),
          panesOverflow: panes.scrollWidth - panes.clientWidth,
          pairCount,
          maxTopDiff: +maxTopDiff.toFixed(2),
          maxHeightDiff: +maxHeightDiff.toFixed(2),
          maxCellOverflow,
          old5H: old5 ? Math.round(old5.getBoundingClientRect().height) : 0,
          new5H: new5 ? Math.round(new5.getBoundingClientRect().height) : 0,
          old6H: old6 ? Math.round(old6.getBoundingClientRect().height) : 0,
          new6H: new6 ? Math.round(new6.getBoundingClientRect().height) : 0,
          old5Marks: [...(old5?.querySelectorAll('mark') || [])].map((m) => m.textContent),
          new5Marks: [...(new5?.querySelectorAll('mark') || [])].map((m) => m.textContent),
          folds: panes.querySelectorAll('.cmp-fold').length
        }
      }, scope)

    await page.$eval('.dv-bar .dv-wrap', (b) => b.click())
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    const wrapOnMetrics = await measureWrappedPairs()

    // Arrows still work with Wrap ON (without opening the fold bar)
    await page.evaluate(async () => {
      const panes = document.querySelector('.cmp-panes')
      panes.scrollTop = 0
      panes.dispatchEvent(new Event('scroll'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    const wN1 = await clickChangeBtn('Next change')
    const wrapArrow1 = await readNavState()
    const wN2 = await clickChangeBtn('Next change')
    const wrapArrow2 = await readNavState()
    const wP1 = await clickChangeBtn('Previous change')
    const wrapArrowPrev = await readNavState()

    // Opening .cmp-fold bar still works with Wrap ON and keeps all 60 pairs level
    await page.$eval('.cmp-fold', (b) => b.click())
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    const wrapAfterUnfold = await measureWrappedPairs()

    // Turning Wrap OFF restores sideways scrolling in Compare columns
    await page.$eval('.dv-bar .dv-wrap', (b) => b.click())
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    const wrapOffScroll = await page.evaluate(async () => {
      const dv = document.querySelector('.dv')
      const oldCol = document.querySelector('.cmp-side.old')
      const newCol = document.querySelector('.cmp-side.new')
      const hNew = document.querySelector('.cmp-hbar .cmp-hscroll.new')
      const line5 = newCol?.querySelector('.cmp-line[data-n="5"]')
      const line5H = line5 ? Math.round(line5.getBoundingClientRect().height) : 0
      const canScrollX = !!newCol && newCol.scrollWidth > newCol.clientWidth + 100
      if (newCol && canScrollX) {
        newCol.scrollLeft = 180
        newCol.dispatchEvent(new Event('scroll'))
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      }
      return {
        wrappedClass: dv.classList.contains('dv-wrapped'),
        line5H,
        canScrollX,
        oldLeft: oldCol?.scrollLeft ?? -1,
        newLeft: newCol?.scrollLeft ?? -1,
        hNewLeft: hNew?.scrollLeft ?? -1
      }
    })

    check(
      wrapOnMetrics.wrappedClass &&
        wrapOnMetrics.panesOverflow <= 2 &&
        wrapOnMetrics.maxCellOverflow <= 2 &&
        wrapOnMetrics.pairCount > 0 &&
        wrapOnMetrics.maxTopDiff <= 1 &&
        wrapOnMetrics.maxHeightDiff <= 1 &&
        wrapOnMetrics.old5H > 30 &&
        wrapOnMetrics.new5H > 30 &&
        wrapOnMetrics.old6H > 30 &&
        wrapOnMetrics.new6H > 30 &&
        wrapOnMetrics.old5Marks.length > 0 &&
        wrapOnMetrics.new5Marks.length > 0 &&
        wrapOnMetrics.folds === 1 &&
        wN1 &&
        wrapArrow1.line5Cur &&
        !wrapArrow1.line50Cur &&
        wN2 &&
        wrapArrow2.line50Cur &&
        !wrapArrow2.line5Cur &&
        wrapArrow2.folds === 1 &&
        wP1 &&
        wrapArrowPrev.line5Cur &&
        wrapAfterUnfold.folds === 0 &&
        wrapAfterUnfold.pairCount === 60 &&
        wrapAfterUnfold.maxTopDiff <= 1 &&
        wrapAfterUnfold.maxHeightDiff <= 1 &&
        !wrapOffScroll.wrappedClass &&
        wrapOffScroll.line5H <= 22 &&
        wrapOffScroll.canScrollX &&
        wrapOffScroll.newLeft >= 170 &&
        Math.abs(wrapOffScroll.oldLeft - wrapOffScroll.newLeft) <= 2 &&
        Math.abs(wrapOffScroll.hNewLeft - wrapOffScroll.newLeft) <= 2,
      '5.1: Wrap ON wraps long lines with level equal-height pairs, word marks, arrows, and unfolding; Wrap OFF restores sideways scroll',
      JSON.stringify({ wrapOnMetrics, wrapArrow1, wrapArrow2, wrapArrowPrev, wrapAfterUnfold, wrapOffScroll })
    )

    // 5.1.5: "Open file" in toolbar for one-file diff (Changes tab) and many-file diff (Stash tab, absent for deleted file)
    await openTab('Commit')
    await until(() => page.$('.changes-list .item[data-path="work.txt"]'), 'work.txt listed for Open file check')
    await page.$eval('.changes-list .item[data-path="work.txt"]', (el) => el.click())
    await until(() => page.$('.dv.cmp .cmp-panes .cmp-line'), 'work.txt opened in Compare')
    const oneFileOpenBtn = await getOpenFileBtn()
    const openCountBeforeOne = openedFiles.length
    const clickedOneOpen = await clickOpenFileBtn()
    if (clickedOneOpen) await until(() => openedFiles.length > openCountBeforeOne, 'one-file file.open sent', 2000).catch(() => {})
    const oneFileOpened = openedFiles.length > openCountBeforeOne ? openedFiles[openedFiles.length - 1] : null

    await openTab('Stash')
    await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Phase5 stash'))), 'Phase5 stash listed for Open file check')
    await clickText('.changes-list .item', 'Phase5 stash')
    await until(() => page.$$eval('.cmp-file', (r) => r.length === 4 && r.some((x) => x.dataset.path === 'p5_deleted.txt')), 'Phase5 stash opened for Open file check')
    const firstStashPath = await page.$eval('.cmp-file[aria-selected="true"]', (el) => el.dataset.path)
    const manyBtnFirst = await getOpenFileBtn()
    const openCountBeforeFirst = openedFiles.length
    const clickedFirstOpen = await clickOpenFileBtn()
    if (clickedFirstOpen) await until(() => openedFiles.length > openCountBeforeFirst, 'first stash file.open sent', 2000).catch(() => {})
    const firstStashOpened = openedFiles.length > openCountBeforeFirst ? openedFiles[openedFiles.length - 1] : null

    const secondTarget = firstStashPath === 'nav_tall.txt' ? 'nav_short.txt' : 'nav_tall.txt'
    await pickByPath(secondTarget)
    await until(
      () => page.evaluate((p) => document.querySelector('.cmp-file[aria-selected="true"]')?.dataset.path === p, secondTarget),
      `${secondTarget} selected for Open file check`
    )
    const manyBtnSecond = await getOpenFileBtn()
    const openCountBeforeSecond = openedFiles.length
    const clickedSecondOpen = await clickOpenFileBtn()
    if (clickedSecondOpen) await until(() => openedFiles.length > openCountBeforeSecond, 'second stash file.open sent', 2000).catch(() => {})
    const secondStashOpened = openedFiles.length > openCountBeforeSecond ? openedFiles[openedFiles.length - 1] : null

    await pickByPath('p5_deleted.txt')
    await until(() => page.$('.cmp-side.new.empty-side'), 'p5_deleted.txt rendered')
    const manyBtnDeleted = await getOpenFileBtn()

    await pickByPath('wrap_test.txt')
    await until(() => page.$('.cmp-line[data-n="5"]'), 'wrap_test.txt rendered after deleted')
    const manyBtnRestored = await getOpenFileBtn()
    const openCountBeforeRestored = openedFiles.length
    const clickedRestoredOpen = await clickOpenFileBtn()
    if (clickedRestoredOpen) await until(() => openedFiles.length > openCountBeforeRestored, 'restored stash file.open sent', 2000).catch(() => {})
    const restoredStashOpened = openedFiles.length > openCountBeforeRestored ? openedFiles[openedFiles.length - 1] : null

    check(
      !!oneFileOpenBtn &&
        eq(oneFileOpened, { repo: REPO, file: 'work.txt' }) &&
        !!manyBtnFirst &&
        eq(firstStashOpened, { repo: REPO, file: firstStashPath }) &&
        !!manyBtnSecond &&
        eq(secondStashOpened, { repo: REPO, file: secondTarget }) &&
        manyBtnDeleted === null &&
        !!manyBtnRestored &&
        eq(restoredStashOpened, { repo: REPO, file: 'wrap_test.txt' }),
      '5.1: Open file works for one-file and many-file diffs, tracks selection, hides on deleted file, and reappears on non-deleted file',
      JSON.stringify({ oneFileOpenBtn, oneFileOpened, manyBtnFirst, firstStashOpened, manyBtnSecond, secondStashOpened, manyBtnDeleted, manyBtnRestored, restoredStashOpened })
    )

    // 5.1.5b: Previous/Next buttons are disabled on binary and pure-renamed files (0 navigable changes) and enabled on changed files
    await clickText('.changes-list .item', 'Rich stash')
    await until(() => page.$$eval('.cmp-file', (rs) => rs.some((r) => r.dataset.path === 'pure_new.txt')), 'Rich stash opened for nav disabled check')
    await pickByPath('blob.bin')
    await until(() => page.$eval('.cmp-panes .dv-note', (el) => el.textContent.includes('Binary file')), 'blob.bin rendered for nav disabled check')
    const binNavState = await getChangeBtnsState()
    await pickByPath('pure_new.txt')
    await until(() => page.$eval('.cmp-panes .dv-note', (el) => /rename/i.test(el.textContent)), 'pure_new.txt rendered for nav disabled check')
    const renNavState = await getChangeBtnsState()
    await pickByPath('rewrite.txt')
    await until(() => page.$('.cmp-line.add'), 'rewrite.txt rendered for nav enabled check')
    const chgNavState = await getChangeBtnsState()
    check(
      eq(binNavState, [
        { name: 'Previous change', disabled: true },
        { name: 'Next change', disabled: true }
      ]) &&
        eq(renNavState, [
          { name: 'Previous change', disabled: true },
          { name: 'Next change', disabled: true }
        ]) &&
        eq(chgNavState, [
          { name: 'Previous change', disabled: false },
          { name: 'Next change', disabled: false }
        ]),
      '5.1: Previous change and Next change buttons are disabled on binary/pure-renamed files and enabled on changed files',
      JSON.stringify({ binNavState, renNavState, chgNavState })
    )

    // 5.1.6: Merge request diff — Open file (changed, added, absent for deleted) and line comments with Wrap ON
    const mrWrapOld = Array.from({ length: 60 }, (_, i) => (i === 19 ? `mr_old_${'x'.repeat(130)}_tokA_${'y'.repeat(130)}` : `mr line ${i + 1}`))
    const mrWrapNew = mrWrapOld.map((l, i) => (i === 19 ? `mr_old_${'x'.repeat(130)}_tokB_${'y'.repeat(130)}` : l))
    const mrWrapText = mrWrapNew.join('\n') + '\n'
    const mrWrapOldSha = gitBlobSha(mrWrapOld.join('\n') + '\n')
    const mrWrapNewSha = gitBlobSha(mrWrapText)
    const mrP5Diff = [
      [
        'diff --git a/mr_wrap.txt b/mr_wrap.txt',
        `index ${mrWrapOldSha.slice(0, 12)}..${mrWrapNewSha.slice(0, 12)} 100644`,
        '--- a/mr_wrap.txt',
        '+++ b/mr_wrap.txt',
        '@@ -17,7 +17,7 @@',
        ' mr line 17',
        ' mr line 18',
        ' mr line 19',
        `-${mrWrapOld[19]}`,
        `+${mrWrapNew[19]}`,
        ' mr line 21',
        ' mr line 22',
        ' mr line 23'
      ].join('\n'),
      [
        'diff --git a/mr_added.txt b/mr_added.txt',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/mr_added.txt',
        '@@ -0,0 +1,3 @@',
        '+mr add 1',
        '+mr add 2',
        '+mr add 3'
      ].join('\n'),
      [
        'diff --git a/mr_deleted.txt b/mr_deleted.txt',
        'deleted file mode 100644',
        '--- a/mr_deleted.txt',
        '+++ /dev/null',
        '@@ -1,3 +0,0 @@',
        '-mr del 1',
        '-mr del 2',
        '-mr del 3'
      ].join('\n')
    ].join('\n') + '\n'

    const mrP5Item = {
      provider: 'github',
      host: 'github.com',
      repo: 'acme/app',
      number: 501,
      url: 'https://github.com/acme/app/pull/501',
      title: 'Phase 5 Wrap & Open PR',
      author: 'dana',
      source: 'feat/p5',
      target: 'main',
      state: 'open',
      updated: Math.floor(Date.now() / 1000),
      roles: ['review']
    }
    const p5PostedComments = []
    overrides['reviews.list'] = async () => ({
      items: [mrP5Item],
      providers: [],
      errors: [],
      repoPath: null,
      repoHost: null
    })
    overrides['reviews.detail'] = async () => ({
      title: mrP5Item.title,
      body: 'Phase 5 MR',
      state: 'open',
      draft: false,
      author: mrP5Item.author,
      created: mrP5Item.updated,
      url: mrP5Item.url,
      source: mrP5Item.source,
      target: mrP5Item.target,
      headSha: '5'.repeat(40),
      commits: [],
      comments: [],
      reviewers: [],
      assignees: [],
      labels: [],
      approvals: { given: 0, required: 0 },
      myApproved: false,
      stats: { files: 3, add: 4, del: 4 },
      merge: {}
    })
    overrides['reviews.checkout'] = async () => ({ path: REPO }) // the request's project is checked out here: Open file opens there
    overrides['reviews.diff'] = async () => ({
      diff: mrP5Diff,
      title: mrP5Item.title,
      cut: false,
      cutFiles: [],
      head: { sha: '5'.repeat(40), repo: 'acme/app', pinned: true }
    })
    overrides['reviews.fileText'] = async (input) => {
      if (input?.path === 'mr_wrap.txt') return { text: mrWrapText, bytes: Buffer.byteLength(mrWrapText, 'utf8'), id: mrWrapNewSha }
      throw Object.assign(new Error(`404 ${input?.path}`), { code: 'action_failed' })
    }
    overrides['reviews.lineComment'] = async (input) => {
      p5PostedComments.push({ path: input?.path, side: input?.side, line: input?.line, body: input?.body })
      return { ok: true }
    }

    await openTab('MR / PR')
    await until(() => page.$('.reviews .history-bar button'), 'MR / PR view rendered for 5.1')
    await clickText('.reviews .history-bar button', 'Refresh')
    await until(() => page.$$eval('.review-row', (rs) => rs.some((r) => r.textContent.includes('Phase 5 Wrap & Open PR'))), 'Phase 5 PR listed')
    await openMrDiff('Phase 5 Wrap & Open PR')
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'Phase 5 PR mr_wrap.txt loaded whole in Compare')

    // Open file in MR diff: changed -> added -> deleted (absent) -> changed (reappears)
    const mrBtnChanged = await getOpenFileBtn('.sheet')
    const openBeforeMrChanged = openedFiles.length
    const clickedMrChanged = await clickOpenFileBtn('.sheet')
    if (clickedMrChanged) await until(() => openedFiles.length > openBeforeMrChanged, 'MR changed file.open sent', 2000).catch(() => {})
    const mrChangedOpened = openedFiles.length > openBeforeMrChanged ? openedFiles[openedFiles.length - 1] : null

    await page.$eval('.sheet .cmp-list .cmp-file[data-path="mr_added.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-side.old.empty-side'), 'MR added file rendered')
    const mrBtnAdded = await getOpenFileBtn('.sheet')
    const openBeforeMrAdded = openedFiles.length
    const clickedMrAdded = await clickOpenFileBtn('.sheet')
    if (clickedMrAdded) await until(() => openedFiles.length > openBeforeMrAdded, 'MR added file.open sent', 2000).catch(() => {})
    const mrAddedOpened = openedFiles.length > openBeforeMrAdded ? openedFiles[openedFiles.length - 1] : null

    await page.$eval('.sheet .cmp-list .cmp-file[data-path="mr_deleted.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .cmp-side.new.empty-side'), 'MR deleted file rendered')
    const mrBtnDeleted = await getOpenFileBtn('.sheet')

    await page.$eval('.sheet .cmp-list .cmp-file[data-path="mr_wrap.txt"]', (el) => el.click())
    await until(() => page.$('.sheet .dv.cmp .cmp-fold'), 'MR mr_wrap.txt reselected')
    const mrBtnReappeared = await getOpenFileBtn('.sheet')

    // Turn Wrap ON in MR diff, verify wrapped pair alignment and posting comments on both new and old sides
    await page.$eval('.sheet .dv-bar .dv-wrap', (b) => b.click())
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    const mrWrapMetrics = await page.evaluate(() => {
      const panes = document.querySelector('.sheet .cmp-panes')
      const old20 =
        panes?.querySelector('.cmp-side.old .cmp-line.commentable[data-n="20"]') ||
        panes?.querySelector('.cmp-block > .cmp-line.old.commentable[data-n="20"]')
      const new20 =
        panes?.querySelector('.cmp-side.new .cmp-line.commentable[data-n="20"]') ||
        panes?.querySelector('.cmp-block > .cmp-line.new.commentable[data-n="20"]')
      const lr = old20?.getBoundingClientRect()
      const rr = new20?.getBoundingClientRect()
      return {
        wrapped: !!document.querySelector('.sheet .dv.dv-wrapped'),
        old20H: lr ? Math.round(lr.height) : 0,
        new20H: rr ? Math.round(rr.height) : 0,
        topDiff: lr && rr ? +Math.abs(lr.top - rr.top).toFixed(2) : 999,
        heightDiff: lr && rr ? +Math.abs(lr.height - rr.height).toFixed(2) : 999
      }
    })

    const mrNewSel = '.sheet .cmp-side.new .cmp-line.commentable[data-n="20"], .sheet .cmp-block > .cmp-line.new.commentable[data-n="20"]'
    const mrOldSel = '.sheet .cmp-side.old .cmp-line.commentable[data-n="20"], .sheet .cmp-block > .cmp-line.old.commentable[data-n="20"]'
    const hasWrappedNewCommentable = !!(await page.$(mrNewSel))
    let mrWrapNewComment = null
    if (hasWrappedNewCommentable) {
      await page.$eval(mrNewSel, (el) => el.click())
      await until(() => page.$('.overlay .dialog'), 'wrapped MR new line 20 comment dialog opened', 2000).catch(() => {})
      if (await page.$('.overlay .dialog')) {
        await page.type('.overlay .dialog textarea', 'Wrapped MR new line 20')
        await page.$eval('.overlay .dialog button[type="submit"]', (b) => b.click())
        await until(() => page.evaluate(() => !document.querySelector('.overlay .dialog')), 'wrapped MR new dialog closed', 2000).catch(() => {})
        await until(() => p5PostedComments.length >= 1, 'wrapped MR new comment posted', 2000).catch(() => {})
        mrWrapNewComment = p5PostedComments[0] || null
      }
    }
    const hasWrappedOldCommentable = !!(await page.$(mrOldSel))
    let mrWrapOldComment = null
    if (hasWrappedOldCommentable) {
      await page.$eval(mrOldSel, (el) => el.click())
      await until(() => page.$('.overlay .dialog'), 'wrapped MR old line 20 comment dialog opened', 2000).catch(() => {})
      if (await page.$('.overlay .dialog')) {
        await page.type('.overlay .dialog textarea', 'Wrapped MR old line 20')
        await page.$eval('.overlay .dialog button[type="submit"]', (b) => b.click())
        await until(() => page.evaluate(() => !document.querySelector('.overlay .dialog')), 'wrapped MR old dialog closed', 2000).catch(() => {})
        await until(() => p5PostedComments.length >= 2, 'wrapped MR old comment posted', 2000).catch(() => {})
        mrWrapOldComment = p5PostedComments[1] || null
      }
    }

    // Restore Wrap OFF and clean up overrides/worktree
    await page.$eval('.sheet .dv-bar .dv-wrap', (b) => b.click())
    await closeSheets()
    delete overrides['file.open']
    delete overrides['reviews.checkout']
    delete overrides['reviews.list']
    delete overrides['reviews.detail']
    delete overrides['reviews.diff']
    delete overrides['reviews.fileText']
    delete overrides['reviews.lineComment']
    g('checkout', '--', 'work.txt')

    check(
      !!mrBtnChanged &&
        eq(mrChangedOpened, { repo: REPO, file: 'mr_wrap.txt' }) &&
        !!mrBtnAdded &&
        eq(mrAddedOpened, { repo: REPO, file: 'mr_added.txt' }) &&
        mrBtnDeleted === null &&
        !!mrBtnReappeared &&
        mrWrapMetrics.wrapped &&
        mrWrapMetrics.old20H > 30 &&
        mrWrapMetrics.new20H > 30 &&
        mrWrapMetrics.topDiff <= 1 &&
        mrWrapMetrics.heightDiff <= 1 &&
        eq(mrWrapNewComment, { path: 'mr_wrap.txt', side: 'new', line: 20, body: 'Wrapped MR new line 20' }) &&
        eq(mrWrapOldComment, { path: 'mr_wrap.txt', side: 'old', line: 20, body: 'Wrapped MR old line 20' }),
      '5.1: MR diff offers Open file for changed/added (hiding on deleted) and keeps line comments working with Wrap ON',
      JSON.stringify({ mrBtnChanged, mrChangedOpened, mrBtnAdded, mrAddedOpened, mrBtnDeleted, mrBtnReappeared, mrWrapMetrics, mrWrapNewComment, mrWrapOldComment })
    )

    // ---- Task 5.2: Translations (Spanish locale) ----
    const waitSettled = async (label) => {
      await until(
        () =>
          page.evaluate(
            () =>
              !document.querySelector('#toolbar [data-op="refresh"]')?.classList.contains('working') &&
              !document.querySelector('#main')?.classList.contains('stale') &&
              !document.querySelector('#main .skeleton-list')
          ),
        label
      )
      await sleep(80)
    }

    const SERVICE_ERR = 'HTTP 503: upstream gateway unavailable'
    const esLarge = makeChangedEntry('es_large.txt', 'esl', { lines: 80, withIndex: true })
    const esChanged = makeChangedEntry('es_changed.txt', 'esc', { lines: 80, withIndex: true })
    const esCut = makeChangedEntry('es_cut.txt', 'esx', { lines: 80, withIndex: true })
    const esErr = makeChangedEntry('es_err.txt', 'ese', { lines: 80, withIndex: true })
    const esMrDiff = [esLarge.diff, esChanged.diff, esCut.diff, esErr.diff].join('\n') + '\n'
    const esMrItem = {
      provider: 'github',
      host: 'github.com',
      repo: 'acme/app',
      number: 502,
      url: 'https://github.com/acme/app/pull/502',
      title: 'Spanish i18n Fallback PR',
      author: 'elena',
      source: 'feat/i18n',
      target: 'main',
      state: 'open',
      updated: Math.floor(Date.now() / 1000),
      roles: ['review']
    }

    let prevDiffMode = null
    try {
      overrides['ui.language'] = async () => ({ lang: 'es' })
      overrides['reviews.list'] = async () => ({
        items: [esMrItem],
        providers: [],
        errors: [],
        repoPath: null,
        repoHost: null
      })
      overrides['reviews.detail'] = async () => ({
        title: esMrItem.title,
        body: 'Spanish locale fallback note check',
        state: 'open',
        draft: false,
        author: esMrItem.author,
        created: esMrItem.updated,
        url: esMrItem.url,
        source: esMrItem.source,
        target: esMrItem.target,
        headSha: '6'.repeat(40),
        commits: [],
        comments: [],
        reviewers: [],
        assignees: [],
        labels: [],
        approvals: { given: 0, required: 0 },
        myApproved: false,
        stats: { files: 4, add: 4, del: 4 },
        merge: {}
      })
      overrides['reviews.diff'] = async () => ({
        diff: esMrDiff,
        title: esMrItem.title,
        cut: false,
        cutFiles: ['es_cut.txt'],
        head: { sha: '6'.repeat(40), repo: 'acme/app', pinned: false }
      })
      overrides['reviews.fileText'] = async (input) => {
        if (input?.path === 'es_large.txt') return { tooLarge: true, bytes: 3 * 1024 * 1024 }
        if (input?.path === 'es_changed.txt') return { text: esChanged.file.text, bytes: esChanged.file.bytes, id: 'deadbeef'.repeat(5) }
        if (input?.path === 'es_err.txt') throw Object.assign(new Error(SERVICE_ERR), { code: 'action_failed' })
        throw Object.assign(new Error(`404 ${input?.path}`), { code: 'action_failed' })
      }

      prevDiffMode = await page.evaluate(() => {
        const prev = localStorage.getItem('gitx.diffMode')
        localStorage.setItem('gitx.diffMode', JSON.stringify('compare'))
        localStorage.setItem('gitx.lang', 'es')
        return prev
      })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await until(
        () => page.evaluate(() => document.querySelector('.lang-pick .lang-code')?.textContent.trim() === 'ES' && !!document.querySelector('.tab')),
        'panel reloaded in Spanish (ES)'
      )
      await waitSettled('initial Spanish refresh settled')

      await openTab('Stash')
      await until(() => page.$$eval('.changes-list .item', (r) => r.some((x) => x.textContent.includes('Primary stash'))), 'Primary stash listed in Spanish')
      await page.evaluate(() => {
        const items = [...document.querySelectorAll('.changes-list .item')].filter((el) => el.textContent.includes('Primary stash'))
        items[0]?.click()
      })
      await until(() => page.$$eval('.cmp-file', (r) => r.length === 5), 'Primary stash 5 files in Spanish Compare')
      await pickByPath('long.txt')
      await until(() => page.$$eval('.cmp-fold', (bs) => bs.length === 2), 'long.txt folded bars rendered in Spanish')
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

      const esUi = await page.evaluate(() => ({
        segBtns: [...document.querySelectorAll('.dv-bar .segmented button')].map((b) => ({
          text: b.textContent.trim(),
          on: b.classList.contains('on')
        })),
        navBtns: [...document.querySelectorAll('.dv-bar .cmp-nav .cmp-nav-btn')].map((b) => ({
          ariaLabel: (b.getAttribute('aria-label') || '').trim(),
          title: (b.title || '').trim()
        })),
        folds: [...document.querySelectorAll('.cmp-fold')].map((b) => b.textContent.trim())
      }))

      await closeSheets()
      await resetSheetWidths()
      await openTab('MR / PR')
      await until(() => page.$('.reviews .history-bar > button.btn.sm'), 'MR / PR view rendered in Spanish')
      const esListed = await page.$$eval('.review-row', (rs) => rs.some((r) => r.textContent.includes('Spanish i18n Fallback PR')))
      if (!esListed) {
        await until(() => page.$eval('.reviews .history-bar > button.btn.sm', (b) => !b.disabled), 'MR / PR refresh button ready in Spanish')
        await page.$eval('.reviews .history-bar > button.btn.sm', (b) => b.click())
      }
      await until(() => page.$$eval('.review-row', (rs) => rs.some((r) => r.textContent.includes('Spanish i18n Fallback PR'))), 'Spanish fallback PR listed')
      await clickText('.review-row', 'Spanish i18n Fallback PR')
      await until(() => page.$$eval('.sheet.mr-detail .mrd-tab', (ts) => ts.length >= 3), 'Spanish MR detail tabs rendered')
      await page.$$eval('.sheet.mr-detail .mrd-tab', (ts) => ts[2]?.click())
      await until(() => page.$('.sheet .dv.cmp'), 'Spanish MR diff opened in Compare')

      const readEsNoteFor = async (rel, marker) => {
        await page.$eval(`.sheet .cmp-list .cmp-file[data-path="${rel}"]`, (el) => el.click())
        await until(
          () =>
            page.evaluate(
              (p, m) =>
                document.querySelector('.sheet .cmp-file[aria-selected="true"]')?.dataset.path === p &&
                !!document.querySelector('.sheet .cmp-panes .cmp-note') &&
                !!document.querySelector('.sheet .cmp-panes')?.textContent.includes(m),
              rel,
              marker
            ),
          `Spanish fallback note rendered for ${rel}`
        )
        return page.$eval('.sheet .cmp-panes .cmp-note', (el) => el.textContent.trim())
      }

      const esNotes = {
        large: await readEsNoteFor('es_large.txt', 'esl new line 42'),
        changed: await readEsNoteFor('es_changed.txt', 'esc new line 42'),
        cut: await readEsNoteFor('es_cut.txt', 'esx new line 42'),
        err: await readEsNoteFor('es_err.txt', 'ese new line 42')
      }

      const EN_LARGE = 'This file is too large to show whole. Showing its changed parts.'
      const EN_CHANGED = 'This file changed after the diff was made. Refresh to see it whole.'
      const EN_CUT = 'This diff was cut because it is very large. Showing the parts that arrived.'
      const EN_ERR = `The whole file could not be loaded (${SERVICE_ERR}). Showing its changed parts.`

      const cmpBtn = esUi.segBtns[2]
      const prevBtn = esUi.navBtns[0]
      const nextBtn = esUi.navBtns[1]

      check(
        esUi.segBtns.length === 3 &&
          !!cmpBtn?.on &&
          cmpBtn.text.length > 0 &&
          cmpBtn.text !== 'Compare' &&
          esUi.navBtns.length === 2 &&
          prevBtn.ariaLabel.length > 0 &&
          prevBtn.ariaLabel !== 'Previous change' &&
          prevBtn.title === prevBtn.ariaLabel &&
          nextBtn.ariaLabel.length > 0 &&
          nextBtn.ariaLabel !== 'Next change' &&
          nextBtn.title === nextBtn.ariaLabel &&
          prevBtn.ariaLabel !== nextBtn.ariaLabel &&
          esUi.folds.length === 2 &&
          esUi.folds[0].includes('96') &&
          !/hidden lines/i.test(esUi.folds[0]) &&
          esUi.folds[0].replace(/\d+/g, '').trim().length > 0 &&
          esUi.folds[1].includes('97') &&
          !/hidden lines/i.test(esUi.folds[1]) &&
          esUi.folds[1].replace(/\d+/g, '').trim().length > 0 &&
          esNotes.large.length > 0 &&
          esNotes.large !== EN_LARGE &&
          !/too large to show whole|Showing its changed parts/i.test(esNotes.large) &&
          esNotes.changed.length > 0 &&
          esNotes.changed !== EN_CHANGED &&
          !/changed after the diff|Refresh to see it whole/i.test(esNotes.changed) &&
          esNotes.cut.length > 0 &&
          esNotes.cut !== EN_CUT &&
          !/diff was cut|parts that arrived/i.test(esNotes.cut) &&
          esNotes.err.includes(SERVICE_ERR) &&
          esNotes.err !== EN_ERR &&
          !/The whole file could not be loaded|Showing its changed parts/i.test(esNotes.err) &&
          esNotes.err.replace(SERVICE_ERR, '').trim().length > 0,
        '5.2: Spanish locale translates Compare button, change arrows, folded bar (with count), and all four fallback notes while keeping service error text verbatim',
        JSON.stringify({ esUi, esNotes })
      )
    } finally {
      await closeSheets().catch(() => {})
      delete overrides['ui.language']
      delete overrides['reviews.list']
      delete overrides['reviews.detail']
      delete overrides['reviews.diff']
      delete overrides['reviews.fileText']
      await page.evaluate((mode) => {
        if (mode === null) localStorage.removeItem('gitx.diffMode')
        else localStorage.setItem('gitx.diffMode', mode)
        localStorage.setItem('gitx.lang', 'en')
      }, prevDiffMode)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await until(
        () => page.evaluate(() => document.querySelector('.lang-pick .lang-code')?.textContent.trim() === 'EN' && !!document.querySelector('.tab')),
        'panel restored to English (EN)'
      )
      await waitSettled('restored English refresh settled')
    }
  }

  // Reads started before the click, and the first list shown before its details are known
  {
    const mr = (number, title) => ({
      provider: 'github', host: 'github.com', repo: 'acme/app', number, url: `https://github.com/acme/app/pull/${number}`, title,
      author: 'dana', source: `feat/ahead-${number}`, target: 'main', state: 'open', updated: Math.floor(Date.now() / 1000), roles: ['review']
    })
    const items = [mr(601, 'Ahead one'), mr(602, 'Ahead two')]
    const list = (extra = {}) => ({ items, providers: [], errors: [], repoPath: null, repoHost: null, ...extra })
    let releaseFull
    const fullHeld = new Promise((r) => { releaseFull = r })
    const listAsks = []
    overrides['reviews.list'] = async (input) => {
      listAsks.push(!!input?.quick)
      if (input?.quick) return list({ partial: true })
      await fullHeld
      return list()
    }
    overrides['reviews.detail'] = async (input) => {
      const it = items.find((m) => m.url === input?.url) || items[0]
      return {
        title: it.title, body: 'Ahead description', state: 'open', draft: false, author: it.author, created: it.updated, url: it.url,
        source: it.source, target: it.target, headSha: '6'.repeat(40), commits: [], comments: [], reviewers: [], assignees: [], labels: [],
        approvals: { given: 0, required: 0 }, myApproved: false, stats: { files: 1, add: 1, del: 1 }, merge: {}
      }
    }
    const row = (n) => `.review-row[data-url="https://github.com/acme/app/pull/${n}"]`
    const closeSheetsAll = async () => {
      while (await page.$('.sheet .sheet-close')) {
        await page.$eval('.sheet .sheet-close', (b) => b.click())
        await sleep(60)
      }
      await until(() => page.evaluate(() => !document.querySelector('.sheet')), 'sheets closed')
    }
    const details = (n) => requests.filter((r) => r.name === 'reviews.detail' && r.input?.url === items[n - 601].url).length
    await page.evaluate(() => localStorage.removeItem('gitx.reviewsCache'))
    await page.reload({ waitUntil: 'domcontentloaded' })
    await until(() => page.$('.tab'), 'tabs loaded for the read-ahead checks')
    await openTab('MR / PR')
    await until(() => page.$(`.reviews.rv-partial ${row(601)}`), 'first rows shown before their details')
    const lockedWhilePartial = await page.evaluate(() => {
      const els = [...document.querySelectorAll('.reviews .review-actions, .reviews .rv-check, .reviews .rv-bulk')]
      return els.length > 0 && els.every((el) => el.inert)
    })
    releaseFull()
    await until(() => page.$(`.reviews:not(.rv-partial) ${row(601)}`), 'full list replaces the first rows')
    const openAfterFull = await page.evaluate(() => ![...document.querySelectorAll('.reviews .review-actions, .reviews .rv-check, .reviews .rv-bulk')].some((el) => el.inert))
    check(lockedWhilePartial && openAfterFull && eq(listAsks.slice(0, 2), [true, false]),
      'the first MR / PR rows are read-only until their details arrive', JSON.stringify({ lockedWhilePartial, openAfterFull, listAsks }))

    await page.hover(row(601))
    await until(() => details(601) === 1, 'a resting pointer reads the request ahead')
    await page.click(row(601))
    await until(() => page.$eval('.sheet', (el) => el.textContent.includes('Ahead description')).catch(() => false), 'request opened from the read started ahead')
    const afterOpen = details(601)
    await closeSheetsAll()
    await page.hover(row(602))
    await until(() => details(602) === 1, 'second request read ahead')
    await new Promise((r) => setTimeout(r, 4300)) // older than a read ahead may be: the click reads again
    await page.click(row(602))
    await until(() => page.$eval('.sheet', (el) => el.textContent.includes('Ahead description')).catch(() => false), 'second request opened')
    await until(() => details(602) >= 2, 'a read ahead that got old is not used')
    await closeSheetsAll()
    check(afterOpen === 1, 'a request opens from the read its row started, asked once', `asked ${afterOpen} times`)

    const hold = () => {
      let release
      const wait = new Promise((resolve) => { release = resolve })
      return { wait, release }
    }
    const press = (sel) => page.$eval(sel, (el) => el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    const click = (sel) => page.$eval(sel, (el) => el.click())
    const locked = (sel) => page.$eval(sel, (el) => !!el.closest('[inert]'))
    const shows = (sel, text) => page.$eval(sel, (el, text) => el.textContent.includes(text), text)
    await page.mouse.move(1, 1)
    const detail = overrides['reviews.detail']
    const detailGate = hold()
    let reads = 0
    overrides['reviews.detail'] = async (input) => {
      const n = ++reads
      if (n > 1) await detailGate.wait
      return { ...await detail(input), canApprove: true, body: 'Detail version ' + n }
    }
    await press(row(601))
    await until(() => reads === 1, 'detail started on press')
    await sleep(1150)
    await click(row(601))
    await until(async () => reads === 2 && await shows('.mrd', 'Detail version 1'), 'older detail preview while reading again')
    check(await locked('.mrd-bar') && await locked('.mrw-approve'), 'detail preview locks decisions and comments')
    detailGate.release()
    await until(() => shows('.mrd', 'Detail version 2'), 'fresh detail replaces preview')
    check(reads === 2 && !await locked('.mrd-bar') && !await locked('.mrw-approve'), 'one fresh detail unlocks decisions and comments')

    const diffGate = hold()
    let diffs = 0
    overrides['reviews.diff'] = async () => {
      const n = ++diffs
      if (n > 1) await diffGate.wait
      return { diff: `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+version ${n}\n` }
    }
    const changes = '.mrd-tab:nth-child(3)'
    await press(changes)
    await until(() => diffs === 1, 'diff started on press')
    await sleep(1150)
    await click(changes)
    await until(async () => diffs === 2 && await shows('.sheet .dv', 'version 1'), 'older diff preview while reading again')
    check(await locked('.sheet .dv') && await locked('.sheet-head .btn.primary'), 'diff preview locks line comments and Review')
    diffGate.release()
    await until(() => shows('.sheet .dv', 'version 2'), 'fresh diff replaces preview')
    check(diffs === 2 && !await locked('.sheet .dv') && !await locked('.sheet-head .btn.primary'), 'one fresh diff unlocks Review')
    await closeSheetsAll()
    delete overrides['reviews.diff']

    const other = path.join(root, 'other').replace(/\\/g, '/')
    g('init', '-q', '-b', 'main', other)
    g('-C', other, 'commit', '--allow-empty', '-qm', 'Initial')
    overrides['repo.inside'] = () => ({ path: root, isRepo: false, children: [{ path: REPO, name: 'First' }, { path: other, name: 'Second' }] })
    const firstFull = hold(), secondQuick = hold(), secondFull = hold()
    const asks = []
    overrides['reviews.list'] = async ({ repo, quick, fresh }) => {
      asks.push({ repo, quick, fresh })
      if (repo === REPO) {
        if (!quick) await firstFull.wait
        return list({ partial: quick })
      }
      if (!fresh) await (quick ? secondQuick : secondFull).wait
      return list({ partial: quick, items: [mr(fresh ? 604 : 603, fresh ? 'Refreshed' : 'Second list')] })
    }
    const project = (path) => ({ provider: 'gitlab', host: 'gitlab.example', path })
    let current = project('group/one')
    const pipes = { pipelines: [], pipelineJobs: [], jobLog: [] }
    const gates = { pipelines: hold(), pipelineJobs: hold(), jobLog: hold() }
    let aheadJobs = hold()
    let missing = false
    overrides.git = async ({ op, args }) => {
      if (op === 'pipeline' && missing) throw new Error('not found')
      if (!Object.hasOwn(pipes, op)) return
      const target = args.project || current
      const n = args.all ? 0 : pipes[op].push(args.project)
      if (op === 'pipelineJobs' && n === 1) await aheadJobs.wait
      if (n === 2) await gates[op].wait
      if (op === 'pipelines' && missing && n === 2) return { project: target, items: [{ id: 9, name: 'Replacement run', state: 'passed' }] }
      if (op === 'pipelines') return { kind: 'gitlab', host: target.host, project: target, branch: 'main', items: [{ id: 7, name: 'Run ' + n, state: 'failed', branch: 'main', title: target.path }] }
      if (op === 'pipelineJobs') return [{ id: 8, name: 'Job ' + n, stage: 'build', state: 'failed' }]
      return { log: 'Log ' + n }
    }
    await page.evaluate(() => localStorage.removeItem('gitx.reviewsCache'))
    await page.reload({ waitUntil: 'domcontentloaded' })
    await until(() => page.$('.folder-tab'), 'folder for review switch')
    await openTab('MR / PR')
    await until(() => page.$(`.rv-partial ${row(601)}`), 'first repository partial list')
    await clickText('.folder-tab', 'Second')
    await until(async () => asks.some((a) => a.repo === other && a.quick) && await page.$('.reviews .skeleton-list'), 'second repository starts its own list')
    check(!await page.$(row(601)), 'switch drops the previous partial list')
    secondQuick.release()
    await until(() => page.$(`.rv-partial ${row(603)}`), 'second partial list')
    firstFull.release()
    await sleep(150)
    check(!!await page.$(`.rv-partial ${row(603)}`) && !await page.$(row(601)), 'late full list cannot replace another repository’s partial list')
    await clickText('.reviews .history-bar button', 'Refresh')
    await until(() => page.$(`.reviews:not(.rv-partial) ${row(604)}`), 'Refresh bypasses pending list')
    secondFull.release()
    await sleep(150)
    check(asks.filter((a) => a.repo === other && a.fresh).length === 1 && !!await page.$(row(604)) && !await page.$(row(603)), 'older answer cannot overwrite Refresh')

    // A complete inbox covers every repository and stays usable while the new one loads.
    const reload = hold()
    overrides['reviews.list'] = async () => { await reload.wait; return list() }
    await clickText('.folder-tab', 'First')
    await until(() => shows('.folder-tab.on .folder-tab-name', 'First'), 'first repository selected')
    await openTab('MR / PR')
    await until(() => page.$(`.reviews:not(.rv-partial) ${row(604)}`), 'last complete inbox retained')
    check(!await locked(`${row(604)} .review-actions`), 'switch keeps complete inbox actions available')
    reload.release()
    await until(() => page.$(row(601)), 'new inbox replaces previous rows')

    await openTab('Pipelines')
    const run = '#main .pipe-row'
    const job = '.sheet .pipe-job'
    await until(() => shows(run, current.path), 'project of pipeline row')
    await press(run)
    await until(() => pipes.pipelines.length === 1 && pipes.pipelineJobs.length === 1, 'run and jobs started ahead')
    await sleep(1150)
    await click(run)
    await until(async () => pipes.pipelines.length === 2 && pipes.pipelineJobs.length === 2 && await shows('.sheet .pipe-row', 'Run 1'), 'preview of pipeline list')
    check(await locked('.sheet .pipe-row') && await locked('.sheet .history-bar .btn'), 'list preview locks run selection and actions')
    aheadJobs.release()
    await until(() => shows(job, 'Job 1'), 'preview of jobs')
    check(await locked(job) && await locked('.sheet .history-bar .btn'), 'preview locks jobs and retry')
    gates.pipelines.release()
    await until(() => shows('.sheet .history-bar', 'Run 2'), 'fresh list with older jobs')
    check(await locked(job), 'fresh list alone cannot unlock older jobs')
    gates.pipelineJobs.release()
    await until(() => shows(job, 'Job 2'), 'fresh jobs')
    check(!await locked(job) && !await locked('.sheet .history-bar .btn'), 'fresh jobs unlock retry')
    await press(job)
    await until(() => pipes.jobLog.length === 1, 'log started ahead')
    await sleep(1150)
    await click(job)
    await until(async () => pipes.jobLog.length === 2 && await shows('.sheet .pl', 'Log 1'), 'preview of log')
    check(await locked('.pipe-crumbs .btn'), 'log preview locks retry')
    gates.jobLog.release()
    await until(() => shows('.sheet .pl', 'Log 2'), 'fresh log')
    check(!await locked('.pipe-crumbs .btn') && Object.values(pipes).every((values) => eq(values, [current, current])), 'each ahead and fresh read uses the row project exactly once')
    await closeSheetsAll()

    // Identical run and job ids in different projects must not share even a recent read.
    await press(run)
    await until(() => pipes.pipelineJobs.length === 3, 'jobs ahead for first project')
    current = project('group/two')
    await click('.pipes-refresh')
    await until(() => shows(run, current.path), 'same run id in second project')
    await click(run)
    await until(() => shows(job, 'Job 4'), 'second project reads its own jobs')
    await press(job)
    await until(() => pipes.jobLog.length === 3, 'log ahead for second project')
    current = project('group/three')
    await click('.sheet .crumb')
    await until(() => shows('.sheet .pipe-row', current.path), 'same run in refreshed list')
    await click('.sheet .pipe-row')
    await until(() => shows(job, 'Job 5'), 'third project jobs')
    await click(job)
    await until(() => shows('.sheet .pl', 'Log 4'), 'third project reads its own log')
    check(eq(pipes.pipelineJobs.slice(2), [project('group/one'), project('group/two'), current]) && eq(pipes.jobLog.slice(2), [project('group/two'), current]), 'jobs and logs with equal ids stay separate by project')
    await closeSheetsAll()

    // Going back during the preview cancels the original run, even if the new project has the same run id.
    await click('.pipes-refresh')
    await until(() => shows(run, current.path), 'refresh the tab before going back')
    gates.pipelines = hold()
    const startPreview = async () => {
      pipes.pipelines.length = pipes.pipelineJobs.length = 0
      await page.evaluate(() => { window.pipeReads = [] })
      await press(run)
      await until(() => pipes.pipelines.length === 1 && pipes.pipelineJobs.length === 1, 'both preview reads started')
      await sleep(1150) // older than a fresh read, still eligible for preview
      await click(run)
      await until(() => pipes.pipelines.length === 2 && pipes.pipelineJobs.length === 2, 'both fresh reads started')
    }
    const finishReads = () => page.evaluate(async () => { await Promise.all(window.pipeReads); delete window.pipeReads })
    await startPreview()
    await until(async () => await shows(job, 'Job 1') && await locked(job), 'run preview before going back')
    current = project('group/four')
    await click('.sheet .crumb')
    await until(() => shows('.sheet .pipe-row', current.path), 'breadcrumb shows the new project list')
    gates.pipelines.release()
    await finishReads()
    check(!await page.$(job) && !await locked('.sheet .pipe-row'), 'late original list cannot reopen the previewed run')
    await click('.sheet .pipe-row')
    await until(() => shows(job, 'Job 3'), 'same id opened from the new project')
    check(!await locked(job) && eq(pipes.pipelineJobs, [project('group/three'), project('group/three'), current]), 'only the new project supplies actionable jobs')
    await closeSheetsAll()

    // The run disappeared from the list and by id. Its outstanding jobs preview must not replace the live list.
    await click('.pipes-refresh')
    await until(() => shows(run, current.path), 'refresh the tab for the missing run')
    aheadJobs = hold()
    missing = true
    await startPreview()
    await until(async () => await shows('.sheet .pipe-row', 'Replacement run') && !await locked('.sheet .pipe-row'), 'fresh list after missing run')
    aheadJobs.release()
    await finishReads()
    check(!await page.$(job) && await shows('.sheet .pipe-row', 'Replacement run') && !await locked('.sheet .pipe-row'), 'late jobs preview leaves the fresh list usable')
    await closeSheetsAll()

    const failedFull = hold()
    overrides['reviews.list'] = async ({ quick }) => {
      if (quick) return list({ partial: true })
      await failedFull.wait
      throw new Error('Full list unavailable')
    }
    await page.evaluate(() => localStorage.removeItem('gitx.reviewsCache'))
    await page.reload({ waitUntil: 'domcontentloaded' })
    await until(() => page.$('.tab'), 'tabs for failed review read')
    await openTab('MR / PR')
    await until(() => page.$(`.rv-partial ${row(601)}`), 'partial rows before a failed read')
    failedFull.release()
    await until(() => shows('.reviews .empty', 'Full list unavailable'), 'follow-up error shown in the active list')
    check(!await page.$('.rv-partial') && !await page.$(row(601)), 'failed follow-up clears the read-only rows')
    overrides['reviews.list'] = () => list()
    await openTab('Pipelines')
    await openTab('MR / PR')
    await until(() => page.$(`.reviews:not(.rv-partial) ${row(601)}`), 'reopening after an error loads a usable list')
    delete overrides.git
    delete overrides['repo.inside']
    delete overrides['reviews.list']
    delete overrides['reviews.detail']
  }

  check(consoleErrors.length === 0, 'no page or console errors', JSON.stringify(consoleErrors))
} catch (e) {
  fails++
  console.log(`FAIL uncaught :: ${e.stack || e.message}`)
} finally {
  if (browser) await browser.close().catch(() => {})
  rmSync(root, { recursive: true, force: true })
}

console.log(fails ? `${fails} failed` : `${results.length}/${results.length} passed`)
process.exit(fails ? 1 : 0)
