// A stand-in for gh and glab in tests (any OS), started by the worker with Node because its path ends
// in .mjs. It answers what the worker asks of the tools: `--version`, `auth status --hostname <host>`,
// `api`, `search prs`, `pr view`, `pr diff`, and `pr review`, each answered from FAKE_FORGE_URL with
// the test token. FAKE_FORGE_KIND (github or gitlab) picks the token header and the path prefix;
// FAKE_FORGE_CLI_LOG gets each call's args as a JSON array plus start/end event objects with timestamps.
// FAKE_FORGE_CLI_DELAY sleeps that many ms; FAKE_FORGE_CLI_LIMIT=1 (or `search`) prints a limit error and exits 1.
import fs from 'node:fs'

const args = process.argv.slice(2)
const logFile = process.env.FAKE_FORGE_CLI_LOG
const logLine = (obj) => {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(obj) + '\n')
}
const exitWith = (code) => {
  logLine({ event: 'end', pid: process.pid, at: Date.now(), args })
  process.exit(code)
}

logLine(args)
logLine({ event: 'start', pid: process.pid, at: Date.now(), args })

if (args[0] === '--version') exitWith(0)
if (args[0] === 'auth') {
  if (process.env.FAKE_FORGE_CLI_HOLD_AUTH) {
    const res = await fetch(process.env.FAKE_FORGE_CLI_HOLD_AUTH).catch(() => null)
    exitWith(res && res.ok ? 0 : 1)
  }
  exitWith(0)
}
if (args[0] === 'config' && args[1] === 'get' && args[2] === 'user') {
  let u = process.env.FAKE_FORGE_CLI_USER || ''
  if (process.env.FAKE_FORGE_CLI_USER_FILE) {
    try {
      u = fs.readFileSync(process.env.FAKE_FORGE_CLI_USER_FILE, 'utf8').trim()
    } catch {
      u = ''
    }
  }
  if (u) {
    process.stdout.write(u + '\n')
    exitWith(0)
  }
  exitWith(1)
}

const delay = +process.env.FAKE_FORGE_CLI_DELAY || 0
if (delay > 0) await new Promise((r) => setTimeout(r, delay))

const github = process.env.FAKE_FORGE_KIND === 'github'
const limitMode = process.env.FAKE_FORGE_CLI_LIMIT
if (limitMode === '1' || (limitMode === 'search' && args[0] === 'search')) {
  process.stderr.write(github ? 'HTTP 403: API rate limit exceeded\n' : 'HTTP 429: Retry later\n')
  exitWith(1)
}

const baseUrl = process.env.FAKE_FORGE_URL || ''
const authHeaders = github ? { Authorization: 'Bearer TESTTOKEN' } : { 'PRIVATE-TOKEN': 'TESTTOKEN' }

function parsePrUrl(u) {
  const m = String(u || '').match(/https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/)
  return m ? { repo: m[1], num: m[2] } : null
}

function failHttp(status, text) {
  process.stderr.write(`HTTP ${status}: ${text}\n`)
  exitWith(1)
}

if (args[0] === 'api') {
  let method = null
  let jq = null
  let apiPath = null
  let hasField = false
  const extraHeaders = {}
  const takesValue = new Set(['--hostname', '-X', '-H', '--input', '--jq', '-f', '-F'])
  for (let i = 1; i < args.length; i++) {
    const a = args[i]
    if (a === '-X') {
      method = args[++i] || 'GET'
    } else if (a === '-H') {
      const raw = args[++i] || ''
      const idx = raw.indexOf(':')
      if (idx > 0) extraHeaders[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim()
    } else if (a === '--jq') {
      jq = args[++i] || null
    } else if (a === '-f' || a === '-F') {
      hasField = true
      i++
    } else if (takesValue.has(a)) {
      i++
    } else if (a.startsWith('-')) {
      continue
    } else if (!apiPath) {
      apiPath = a
    }
  }
  if (!apiPath) exitWith(1)
  method ||= hasField ? 'POST' : 'GET'
  const clean = apiPath.replace(/^\//, '')
  const res = await fetch(baseUrl + (github ? '/' : '/api/v4/') + clean, { method, headers: { ...authHeaders, ...extraHeaders } })
  const text = await res.text()
  if (res.status >= 400) failHttp(res.status, text)
  if (jq === '.login') {
    const json = text ? JSON.parse(text) : {}
    process.stdout.write(String(json?.login ?? '') + '\n')
  } else {
    process.stdout.write(text)
  }
  exitWith(0)
}

if (args[0] === 'search' && args[1] === 'prs') {
  const q = encodeURIComponent(args.slice(2).join(' '))
  const res = await fetch(`${baseUrl}/search/issues?q=${q}`, { method: 'GET', headers: authHeaders })
  const text = await res.text()
  if (res.status >= 400) failHttp(res.status, text)
  const json = text ? JSON.parse(text) : {}
  const list = Array.isArray(json)
    ? json
    : (json.items || []).map((p) => ({
        number: p.number,
        title: p.title,
        url: p.html_url || p.url,
        repository: p.repository || { nameWithOwner: String(p.repository_url || '').replace(/^.*\/repos\//, '') },
        author: p.author || { login: p.user?.login || '' },
        updatedAt: p.updatedAt || p.updated_at,
        isDraft: !!(p.isDraft ?? p.draft),
        labels: p.labels || [],
        commentsCount: p.commentsCount ?? p.comments ?? 0,
        state: p.pull_request?.merged_at ? 'MERGED' : String(p.state || 'OPEN').toUpperCase(),
        assignees: p.assignees || []
      }))
  process.stdout.write(JSON.stringify(list))
  exitWith(0)
}

if (args[0] === 'pr' && args[1] === 'view') {
  const pr = parsePrUrl(args[2])
  if (!pr) exitWith(1)
  const jqIdx = args.indexOf('--jq')
  const jq = jqIdx >= 0 ? args[jqIdx + 1] : null
  const res = await fetch(`${baseUrl}/repos/${pr.repo}/pulls/${pr.num}`, { method: 'GET', headers: authHeaders })
  const text = await res.text()
  if (res.status >= 400) failHttp(res.status, text)
  const p = text ? JSON.parse(text) : {}
  if (jq && /statusCheckRollup/.test(jq)) {
    process.stdout.write(JSON.stringify(p.statusCheckRollup || []))
  } else {
    process.stdout.write(
      JSON.stringify({
        title: p.title || '',
        body: p.body || '',
        baseRefName: p.base?.ref || p.baseRefName || 'main',
        headRefName: p.head?.ref || p.headRefName || 'feat',
        headRefOid: p.head?.sha || p.headRefOid || 'abc'
      })
    )
  }
  exitWith(0)
}

if (args[0] === 'pr' && args[1] === 'diff') {
  const pr = parsePrUrl(args[2])
  if (!pr) exitWith(1)
  const res = await fetch(`${baseUrl}/repos/${pr.repo}/pulls/${pr.num}`, {
    method: 'GET',
    headers: { ...authHeaders, Accept: 'application/vnd.github.diff' }
  })
  const text = await res.text()
  if (res.status >= 400) failHttp(res.status, text)
  process.stdout.write(text)
  exitWith(0)
}

if (args[0] === 'pr' && args[1] === 'review') {
  const pr = parsePrUrl(args[2])
  if (!pr) exitWith(1)
  const res = await fetch(`${baseUrl}/repos/${pr.repo}/pulls/${pr.num}/reviews`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'APPROVE' })
  })
  const text = await res.text()
  if (res.status >= 400) failHttp(res.status, text)
  process.stdout.write(text)
  exitWith(0)
}

exitWith(1)
