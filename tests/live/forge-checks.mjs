// Live read-only checks of GitHub, GitLab, Bitbucket Cloud and gh/glab CLI sign-in.
// Usage:
//   node live/forge-checks.mjs            run all live checks (GET only, <= 30 requests)
//   node live/forge-checks.mjs --dry-run  print planned requests without sending any or reading logins
// Optional flags:
//   --github-repo owner/repo              public GitHub repo for Check 3 (default: cli/cli)
//   --gitlab-host host                    GitLab host for Checks 4 and 5 (default: gitlab.com)
//   --gitlab-project id-or-path           optional GitLab project for Check 4 pipelines
//   --bb-repo workspace/repo              public Bitbucket repo (default: bitbucketpipelines/bitbucket-pipes-toolkit)
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const args = process.argv.slice(2)
const DRY_RUN = args.includes('--dry-run')
const argVal = (flag, fallback) => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const GITHUB_HOST = 'github.com'
const GITHUB_REPO = argVal('--github-repo', 'cli/cli')
const GITLAB_HOST = argVal('--gitlab-host', 'gitlab.com')
const GITLAB_PROJECT = argVal('--gitlab-project', '')
const BB_REPO = argVal('--bb-repo', 'bitbucketpipelines/bitbucket-pipes-toolkit')

const CLI_PATH_RE = /^[A-Za-z0-9._/-]+$/
for (const [flag, val] of [['--github-repo', GITHUB_REPO], ['--gitlab-project', GITLAB_PROJECT], ['--bb-repo', BB_REPO]]) {
  if (val && !CLI_PATH_RE.test(val)) {
    console.error(`Usage: ${flag} may contain only [A-Za-z0-9._/-]`)
    process.exit(2)
  }
}

const MAX_REQUESTS = 30
const HEADER_RE = /^(x-ratelimit-|ratelimit-|retry-after|etag|last-modified|cache-control|vary|x-poll-interval)/i
const FINISHED_PIPE = new Set(['success', 'failed', 'canceled', 'skipped'])
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function parsePositiveInt(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? String(v) : null
  if (typeof v === 'string' && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v))) return v
  return null
}

function isCommitSha(v) {
  return typeof v === 'string' && SHA_RE.test(v)
}

let requestCount = 0
const printedChecks = new Set()

function emitCheck(label, text) {
  if (printedChecks.has(label)) return
  printedChecks.add(label)
  console.log(`CHECK ${label} ${text}`)
}

function formatPath(urlStr) {
  const u = new URL(urlStr)
  const keys = [...new Set(u.searchParams.keys())]
  return keys.length ? `${u.pathname}?${keys.join('&')}` : u.pathname
}

function interestingHeaderNames(headers) {
  const names = []
  for (const [k] of headers.entries()) {
    if (HEADER_RE.test(k)) names.push(k.toLowerCase())
  }
  return [...new Set(names)].sort()
}

function isUsableToken(token) {
  return typeof token === 'string' && token.length > 0 && /^[\x20-\x7E]+$/.test(token) && token === token.trim()
}

function safeErrorInfo(err) {
  const name = typeof err?.name === 'string' && err.name ? err.name : 'Error'
  const causeCode = typeof err?.cause?.code === 'string' && err.cause.code ? err.cause.code : null
  return { name, causeCode }
}

function formatSafeError(info) {
  return info.causeCode ? `${info.name}, ${info.causeCode}` : info.name
}

function readGitCredential(host) {
  try {
    const out = execFileSync('git', ['-c', 'credential.interactive=never', 'credential', 'fill'], {
      input: `protocol=https\nhost=${host}\n\n`,
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
    })
    const kv = {}
    let malformed = false
    for (const line of out.split(/\r?\n/)) {
      if (!line) continue
      const idx = line.indexOf('=')
      if (idx > 0) kv[line.slice(0, idx)] = line.slice(idx + 1)
      else malformed = true
    }
    if (malformed && kv.password) return { state: 'unusable' }
    if (!kv.password) return { state: 'none' }
    if (!isUsableToken(kv.password)) return { state: 'unusable' }
    return { state: 'ok', username: kv.username || '', token: kv.password }
  } catch {
    return { state: 'none' }
  }
}

async function getJson(urlStr, headers = {}, label = '') {
  const method = 'GET'
  if (requestCount >= MAX_REQUESTS) {
    console.log(`REQ cap reached (${MAX_REQUESTS})`)
    return { status: 0, headers: new Headers(), json: null, headerNames: [], error: { name: 'RequestCapError', causeCode: null } }
  }
  requestCount += 1
  const safePath = formatPath(urlStr)
  const host = new URL(urlStr).host

  if (DRY_RUN) {
    console.log(`DRY-RUN #${String(requestCount).padStart(2, '0')} ${method} ${host}${safePath}${label ? ` [${label}]` : ''}`)
    return { status: 0, headers: new Headers(), json: null, headerNames: [], error: null }
  }

  let res
  try {
    res = await fetch(urlStr, {
      method,
      headers: { 'User-Agent': 'git-control-live-check', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000)
    })
  } catch (err) {
    const error = safeErrorInfo(err)
    console.log(`REQ #${String(requestCount).padStart(2, '0')} ${method} ${host}${safePath} failed name=${error.name}${error.causeCode ? ` cause=${error.causeCode}` : ''}`)
    return { status: 0, headers: new Headers(), json: null, headerNames: [], error }
  }

  const headerNames = interestingHeaderNames(res.headers)
  console.log(`REQ #${String(requestCount).padStart(2, '0')} ${method} ${host}${safePath} status=${res.status} headers=[${headerNames.join(', ')}]`)

  // Never follow 3xx responses; treat them as the request's final result without parsing a redirect body.
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel?.().catch(() => {})
    return { status: res.status, headers: res.headers, json: null, headerNames, error: null }
  }

  let text = ''
  try {
    text = await res.text()
  } catch (err) {
    const error = safeErrorInfo(err)
    console.log(`REQ #${String(requestCount).padStart(2, '0')} ${method} ${host}${safePath} body-failed name=${error.name}${error.causeCode ? ` cause=${error.causeCode}` : ''}`)
    return { status: res.status, headers: res.headers, json: null, headerNames, error }
  }

  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {}
  return { status: res.status, headers: res.headers, json, headerNames, error: null }
}

// ---------- Check 3: GitHub conditional requests (304 without consuming allowance) ----------
async function runGitHubCheck() {
  if (DRY_RUN) {
    const base = 'https://api.github.com'
    const repo = GITHUB_REPO
    await getJson(`${base}/search/issues?per_page=1&sort=updated&q=placeholder`, {}, 'check3 search 1st')
    await getJson(`${base}/search/issues?per_page=1&sort=updated&q=placeholder`, {}, 'check3 search 2nd If-None-Match')
    await getJson(`${base}/repos/${repo}/pulls/:number`, {}, 'check3 pull 1st')
    await getJson(`${base}/repos/${repo}/pulls/:number`, {}, 'check3 pull 2nd If-None-Match')
    await getJson(`${base}/repos/${repo}/pulls/:number/reviews?per_page=100`, {}, 'check3 reviews 1st')
    await getJson(`${base}/repos/${repo}/pulls/:number/reviews?per_page=100`, {}, 'check3 reviews 2nd If-None-Match')
    await getJson(`${base}/repos/${repo}/commits/:sha/check-runs`, {}, 'check3 check-runs 1st')
    await getJson(`${base}/repos/${repo}/commits/:sha/check-runs`, {}, 'check3 check-runs 2nd If-None-Match')
    await getJson(`${base}/repos/${repo}/actions/runs?per_page=5`, {}, 'check3 runs-list 1st')
    await getJson(`${base}/repos/${repo}/actions/runs?per_page=5`, {}, 'check3 runs-list 2nd If-None-Match')
    return
  }

  const cred = readGitCredential(GITHUB_HOST)
  if (cred.state === 'none') {
    emitCheck('3', 'not run: no saved Git login for github.com')
    return
  }
  if (cred.state === 'unusable') {
    emitCheck('3', 'not run: saved login has an unusable value')
    return
  }

  const auth = { Authorization: `Bearer ${cred.token}`, Accept: 'application/vnd.github+json' }
  const base = 'https://api.github.com'
  const kept = []
  const details = []
  let firstError = null
  let anyResponse = false

  const probePair = async (kind, url) => {
    const r1 = await getJson(url, auth)
    if (r1.error) {
      firstError ||= r1.error
      details.push(`${kind}: request failed (${formatSafeError(r1.error)})`)
      return r1
    }
    anyResponse = true
    const etag = r1.headers.get('etag')
    const rem1 = r1.headers.get('x-ratelimit-remaining')
    const res1 = r1.headers.get('x-ratelimit-resource')
    const reset1 = r1.headers.get('x-ratelimit-reset')
    if (r1.status !== 200 || !etag) {
      details.push(`${kind}: first=${r1.status} etag=${etag ? 'yes' : 'no'}`)
      return r1
    }
    const r2 = await getJson(url, { ...auth, 'If-None-Match': etag })
    if (r2.error) {
      firstError ||= r2.error
      details.push(`${kind}: repeat failed (${formatSafeError(r2.error)})`)
      return r1
    }
    const rem2 = r2.headers.get('x-ratelimit-remaining')
    const res2 = r2.headers.get('x-ratelimit-resource')
    const reset2 = r2.headers.get('x-ratelimit-reset')
    const sameWindow = res1 !== null && res2 !== null && res1 === res2 && reset1 !== null && reset2 !== null && reset1 === reset2
    if (!sameWindow) {
      details.push(`${kind}: ${r1.status}->${r2.status} cannot tell (window changed)`)
      return r1
    }
    const unchanged = rem1 !== null && rem2 !== null && Number(rem2) >= Number(rem1)
    if (r2.status === 304 && unchanged) kept.push(kind)
    details.push(`${kind}: ${r1.status}->${r2.status} remaining_unchanged=${unchanged ? 'yes' : 'no'}`)
    return r1
  }

  const searchUrl = `${base}/search/issues?per_page=5&sort=updated&q=${encodeURIComponent(`is:pr is:open repo:${GITHUB_REPO}`)}`
  const s1 = await probePair('search', searchUrl)
  const prItem = s1.json?.items?.[0]
  const prNumber = parsePositiveInt(prItem?.number)

  if (prNumber) {
    const pullUrl = `${base}/repos/${GITHUB_REPO}/pulls/${prNumber}`
    const p1 = await probePair('pull', pullUrl)
    await probePair('reviews', `${base}/repos/${GITHUB_REPO}/pulls/${prNumber}/reviews?per_page=100`)
    const sha = isCommitSha(p1.json?.head?.sha) ? p1.json.head.sha : null
    if (sha) {
      await probePair('check-runs', `${base}/repos/${GITHUB_REPO}/commits/${sha}/check-runs`)
    } else {
      details.push('check-runs: skipped (no valid head sha)')
    }
  } else if (!s1.error) {
    details.push(`pull/reviews/check-runs: skipped (${prItem ? 'invalid PR number' : 'no open PR found in search'})`)
  }

  await probePair('runs list', `${base}/repos/${GITHUB_REPO}/actions/runs?per_page=5`)

  if (!anyResponse && firstError) {
    emitCheck('3', `not run: request failed (${formatSafeError(firstError)})`)
    return
  }
  const result = kept.length ? kept.join(', ') : 'drop'
  emitCheck('3', `${result} (read-only 304 check; changed-answer new ETag per github_api.md; ${details.join('; ')})`)
}

// ---------- Checks 4 & 5: GitLab updated_after and MR/pipeline timestamp ----------
async function runGitLabChecks() {
  if (DRY_RUN) {
    const base = `https://${GITLAB_HOST}/api/v4`
    await getJson(`${base}/merge_requests?scope=all&state=opened&order_by=updated_at&sort=desc&per_page=20`, {}, 'check4 mr unfiltered')
    await getJson(`${base}/merge_requests?scope=all&state=opened&order_by=updated_at&sort=desc&updated_after=placeholder&per_page=20`, {}, 'check4 mr filtered')
    await getJson(`${base}/projects/:id/pipelines?order_by=updated_at&sort=desc&per_page=20`, {}, 'check4 pipelines unfiltered')
    await getJson(`${base}/projects/:id/pipelines?order_by=updated_at&sort=desc&updated_after=placeholder&per_page=20`, {}, 'check4 pipelines filtered')
    await getJson(`${base}/projects/:id/merge_requests/:iid`, {}, 'check5 mr detail head_pipeline')
    return
  }

  const cred = readGitCredential(GITLAB_HOST)
  if (cred.state === 'none') {
    emitCheck('4', `not run: no saved Git login for ${GITLAB_HOST}`)
    emitCheck('5', `not run: no saved Git login for ${GITLAB_HOST}`)
    return
  }
  if (cred.state === 'unusable') {
    emitCheck('4', 'not run: saved login has an unusable value')
    emitCheck('5', 'not run: saved login has an unusable value')
    return
  }

  const base = `https://${GITLAB_HOST}/api/v4`
  let authHeader = { Authorization: `Bearer ${cred.token}` }
  const rateLimitHeaders = new Set()

  const glGet = async (apiPath) => {
    let r = await getJson(base + apiPath, { Accept: 'application/json', ...authHeader })
    if (!r.error && r.status === 401 && 'Authorization' in authHeader) {
      authHeader = { 'PRIVATE-TOKEN': cred.token }
      r = await getJson(base + apiPath, { Accept: 'application/json', ...authHeader })
    }
    for (const h of r.headerNames) {
      if (/ratelimit|retry-after/i.test(h)) rateLimitHeaders.add(h)
    }
    return r
  }

  // Pick a whole-second cutoff strictly between newest and oldest updated_at so filtered can return >=1 and < all.length.
  const pickCutoff = (items) => {
    const times = items.map((x) => Date.parse(x.updated_at)).filter(Number.isFinite).sort((a, b) => b - a)
    if (times.length < 2 || times[0] - times[times.length - 1] < 2000) return null
    const midSec = Math.floor((times[0] + times[times.length - 1]) / 2000) * 1000
    if (midSec <= times[times.length - 1] || midSec >= times[0]) return null
    return new Date(midSec).toISOString()
  }

  // GitLab's updated_after is inclusive ("on or after") and second-level precision can produce an equal timestamp, never older.
  const allAtOrAfter = (items, cutoffMs) => items.every((item) => {
    const ts = Date.parse(item.updated_at)
    return Number.isFinite(ts) && ts >= cutoffMs
  })

  // 4a: Merge requests updated_after
  const mrBase = GITLAB_PROJECT
    ? `/projects/${encodeURIComponent(GITLAB_PROJECT)}/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=20`
    : '/merge_requests?scope=all&state=opened&order_by=updated_at&sort=desc&per_page=20'
  const mrUnfiltered = await glGet(mrBase)
  let mrVerdict = 'not run: cannot tell'
  const mrList = !mrUnfiltered.error && Array.isArray(mrUnfiltered.json) ? mrUnfiltered.json : []
  let projectId = GITLAB_PROJECT || mrList.map((m) => parsePositiveInt(m?.project_id)).find(Boolean) || ''

  if (mrUnfiltered.error) {
    mrVerdict = `not run: request failed (${formatSafeError(mrUnfiltered.error)})`
  } else if (mrUnfiltered.status === 200 && mrList.length >= 2) {
    const cutoff = pickCutoff(mrList)
    if (cutoff) {
      const mrFiltered = await glGet(`${mrBase}&updated_after=${encodeURIComponent(cutoff)}`)
      if (mrFiltered.error) {
        mrVerdict = `not run: request failed (${formatSafeError(mrFiltered.error)})`
      } else {
        const fList = Array.isArray(mrFiltered.json) ? mrFiltered.json : []
        const cutoffMs = Date.parse(cutoff)
        const allNewer = allAtOrAfter(fList, cutoffMs)
        if (mrFiltered.status === 200 && fList.length >= 1 && fList.length < mrList.length && allNewer) {
          mrVerdict = 'keep'
        } else {
          mrVerdict = `not run: cannot tell (status=${mrFiltered.status}, unfiltered=${mrList.length}, filtered=${fList.length}, allNewer=${allNewer})`
        }
      }
    }
  } else {
    mrVerdict = `not run: cannot tell (status=${mrUnfiltered.status}, unfiltered=${mrList.length})`
  }

  // Discover a readable project if MR list was empty or failed
  let projLookupError = null
  if (!projectId) {
    const projRes = await glGet('/projects?membership=true&order_by=last_activity_at&sort=desc&per_page=5')
    if (projRes.error) {
      projLookupError = projRes.error
    } else if (Array.isArray(projRes.json)) {
      projectId = projRes.json.map((p) => parsePositiveInt(p?.id)).find(Boolean) || ''
    }
  }

  // 4b: Pipelines updated_after
  let pipeVerdict = 'not run: cannot tell'
  if (projLookupError) {
    pipeVerdict = `not run: request failed (${formatSafeError(projLookupError)})`
  } else if (projectId) {
    const encProj = encodeURIComponent(projectId)
    const pUnfiltered = await glGet(`/projects/${encProj}/pipelines?order_by=updated_at&sort=desc&per_page=20`)
    if (pUnfiltered.error) {
      pipeVerdict = `not run: request failed (${formatSafeError(pUnfiltered.error)})`
    } else {
      const pList = Array.isArray(pUnfiltered.json) ? pUnfiltered.json : []
      if (pUnfiltered.status === 200 && pList.length >= 2) {
        const cutoff = pickCutoff(pList)
        if (cutoff) {
          const pFiltered = await glGet(`/projects/${encProj}/pipelines?order_by=updated_at&sort=desc&updated_after=${encodeURIComponent(cutoff)}&per_page=20`)
          if (pFiltered.error) {
            pipeVerdict = `not run: request failed (${formatSafeError(pFiltered.error)})`
          } else {
            const fList = Array.isArray(pFiltered.json) ? pFiltered.json : []
            const cutoffMs = Date.parse(cutoff)
            const allNewer = allAtOrAfter(fList, cutoffMs)
            if (pFiltered.status === 200 && fList.length >= 1 && fList.length < pList.length && allNewer) {
              pipeVerdict = 'keep'
            } else {
              pipeVerdict = `not run: cannot tell (status=${pFiltered.status}, unfiltered=${pList.length}, filtered=${fList.length}, allNewer=${allNewer})`
            }
          }
        }
      } else {
        pipeVerdict = `not run: cannot tell (status=${pUnfiltered.status}, unfiltered=${pList.length})`
      }
    }
  } else {
    pipeVerdict = 'not run: cannot tell (no readable project found)'
  }

  const rlList = [...rateLimitHeaders].sort().join(', ') || 'none'
  emitCheck('4', `merge requests ${mrVerdict}; pipelines ${pipeVerdict} (ratelimit headers: ${rlList})`)

  // Check 5: eligibility from head_pipeline.finished_at (within last 24 hours); comparison uses updated_at values only.
  if (mrUnfiltered.error) {
    emitCheck('5', `not run: request failed (${formatSafeError(mrUnfiltered.error)})`)
    return
  }
  let check5 = null
  let missingTime = null
  let detailError = null
  const dayMs = 24 * 3600_000
  const now = Date.now()
  for (const m of mrList.slice(0, 3)) {
    const pid = parsePositiveInt(m?.project_id)
    const iid = parsePositiveInt(m?.iid)
    if (!pid || !iid) continue
    const detail = await glGet(`/projects/${pid}/merge_requests/${iid}`)
    if (detail.error) {
      detailError ||= detail.error
      continue
    }
    const hp = detail.json?.head_pipeline
    if (!hp || !FINISHED_PIPE.has(hp.status)) continue
    if (!hp.finished_at) {
      missingTime ||= 'pipeline finished_at'
      continue
    }
    const finishedMs = Date.parse(hp.finished_at)
    if (!Number.isFinite(finishedMs)) {
      missingTime ||= 'pipeline finished_at'
      continue
    }
    if (now - finishedMs > dayMs) continue
    if (!detail.json.updated_at || !Number.isFinite(Date.parse(detail.json.updated_at))) {
      missingTime ||= 'merge request updated_at'
      continue
    }
    if (!hp.updated_at || !Number.isFinite(Date.parse(hp.updated_at))) {
      missingTime ||= 'pipeline updated_at'
      continue
    }
    const mrAt = Date.parse(detail.json.updated_at)
    const pipeAt = Date.parse(hp.updated_at)
    const deltaSec = Math.round((mrAt - pipeAt) / 1000)
    check5 = pipeAt > mrAt
      ? `no (pipeline updated_at is ${Math.abs(deltaSec)}s after MR updated_at)`
      : `yes (MR updated_at is ${deltaSec}s vs pipeline updated_at)`
    break
  }
  if (!check5) {
    check5 = missingTime
      ? `not run: ${missingTime} missing`
      : detailError
        ? `not run: request failed (${formatSafeError(detailError)})`
        : 'not run: no merge request with a pipeline finished in the last 24 hours'
  }
  emitCheck('5', check5)
}

// ---------- Bitbucket (public repository, no login) ----------
async function runBitbucketCheck() {
  const since = new Date(Date.now() - 365 * 24 * 3600_000).toISOString()
  const q = encodeURIComponent(`updated_on>"${since}"`)
  const url = `https://api.bitbucket.org/2.0/repositories/${BB_REPO}/pullrequests?state=OPEN&state=MERGED&sort=-updated_on&pagelen=10&q=${q}`
  if (DRY_RUN) {
    await getJson(url, {}, 'check bitbucket public PR filter')
    return
  }
  const r = await getJson(url, { Accept: 'application/json' })
  if (r.error) {
    emitCheck('bitbucket', `not run: request failed (${formatSafeError(r.error)})`)
    return
  }
  const rlHeaders = r.headerNames.filter((h) => /ratelimit|retry-after/i.test(h))
  const count = Array.isArray(r.json?.values) ? r.json.values.length : 'n/a'
  emitCheck('bitbucket', `status=${r.status} values=${count} ratelimit_headers=${rlHeaders.length ? rlHeaders.join(', ') : 'none'}`)
}

// ---------- Check 7: CLI local account name without a network request ----------
function parseYamlUserForHost(text, host) {
  const lines = String(text || '').split(/\r?\n/)
  let inHost = false
  let hostIndent = -1
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (inHost && indent <= hostIndent) inHost = false
    const hostMatch = line.match(/^(\s*)([^\s:#]+):\s*$/)
    if (hostMatch && hostMatch[2].replace(/^['"]|['"]$/g, '') === host) {
      inHost = true
      hostIndent = hostMatch[1].length
      continue
    }
    if (inHost) {
      const userMatch = line.match(/^\s*user:\s*(.+?)\s*$/)
      if (userMatch) return userMatch[1].replace(/^['"]|['"]$/g, '')
    }
  }
  return null
}

function offlineEnv(extraEnv = {}) {
  const env = { ...process.env }
  delete env.NO_PROXY
  delete env.no_proxy
  const closed = 'http://127.0.0.1:9'
  env.HTTPS_PROXY = closed
  env.https_proxy = closed
  env.HTTP_PROXY = closed
  env.http_proxy = closed
  env.ALL_PROXY = closed
  env.all_proxy = closed
  return { ...env, ...extraEnv }
}

function runOffline(bin, cmdArgs, extraEnv = {}) {
  const env = offlineEnv(extraEnv)
  try {
    const stdout = execFileSync(bin, cmdArgs, { encoding: 'utf8', timeout: 8000, env, stdio: ['pipe', 'pipe', 'pipe'] })
    return { ok: true, out: stdout }
  } catch (e) {
    return { ok: false, out: `${e.stdout || ''}\n${e.stderr || ''}` }
  }
}

function isInstalled(bin) {
  try {
    execFileSync(bin, ['--version'], { timeout: 5000, env: offlineEnv(), stdio: ['ignore', 'ignore', 'ignore'] })
    return true
  } catch {
    return false
  }
}

function checkGhOffline() {
  if (!isInstalled('gh')) return 'not run: not installed'
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitx-gh-check-'))
  try {
    fs.writeFileSync(
      path.join(tmp, 'hosts.yml'),
      'github.com:\n    oauth_token: not-a-real-token-1\n    user: probe-gh-user\n    git_protocol: https\nalt.example.test:\n    oauth_token: not-a-real-token-2\n    user: probe-alt-user\n    git_protocol: https\n'
    )
    const baseEnv = { GH_CONFIG_DIR: tmp, GH_HOST: '', GH_TOKEN: '', GITHUB_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '' }

    // 1. gh auth status --hostname github.com
    const s1 = runOffline('gh', ['auth', 'status', '--hostname', 'github.com'], baseEnv)
    const s1Alt = runOffline('gh', ['auth', 'status', '--hostname', 'alt.example.test'], baseEnv)
    const s1Tok = runOffline('gh', ['auth', 'status', '--hostname', 'github.com'], { ...baseEnv, GH_TOKEN: 'not-a-real-token-env' })
    if (s1.ok && /probe-gh-user/.test(s1.out) && s1Alt.ok && /probe-alt-user/.test(s1Alt.out) && !/probe-gh-user/.test(s1Tok.out)) {
      return 'gh auth status --hostname <host>'
    }

    // 2. gh config get user -h github.com
    const s2 = runOffline('gh', ['config', 'get', 'user', '-h', 'github.com'], baseEnv)
    const s2Alt = runOffline('gh', ['config', 'get', 'user', '-h', 'alt.example.test'], baseEnv)
    if (s2.ok && s2.out.trim() === 'probe-gh-user' && s2Alt.ok && s2Alt.out.trim() === 'probe-alt-user') {
      return 'gh config get user -h <host> (skip when GH_TOKEN/GITHUB_TOKEN set)'
    }

    // 3. hosts.yml (with GH_CONFIG_DIR, GH_HOST, and GH_TOKEN guard)
    const readHostsYml = (host, env) => {
      if (env.GH_TOKEN || env.GITHUB_TOKEN || (host !== 'github.com' && env.GITHUB_ENTERPRISE_TOKEN)) return null
      const targetHost = host || env.GH_HOST || 'github.com'
      const dir = env.GH_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'gh')
      const file = path.join(dir, 'hosts.yml')
      if (!fs.existsSync(file)) return null
      return parseYamlUserForHost(fs.readFileSync(file, 'utf8'), targetHost)
    }
    if (
      readHostsYml('github.com', baseEnv) === 'probe-gh-user' &&
      readHostsYml('', { ...baseEnv, GH_HOST: 'alt.example.test' }) === 'probe-alt-user' &&
      readHostsYml('github.com', { ...baseEnv, GH_TOKEN: 'not-a-real-token-env' }) === null
    ) {
      return 'read hosts.yml (GH_CONFIG_DIR / ~/.config/gh/hosts.yml; unknown when GH_TOKEN set)'
    }
    return 'none'
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

function checkGlabOffline() {
  if (!isInstalled('glab')) return 'not run: not installed'
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitx-glab-check-'))
  try {
    fs.writeFileSync(
      path.join(tmp, 'config.yml'),
      'hosts:\n  gitlab.com:\n    token: not-a-real-token-3\n    user: probe-glab-user\n  alt.example.test:\n    token: not-a-real-token-4\n    user: probe-alt-user\n'
    )
    const baseEnv = { GLAB_CONFIG_DIR: tmp, GITLAB_HOST: '', GITLAB_TOKEN: '', GLAB_TOKEN: '' }

    // 1. glab auth status --hostname gitlab.com
    const s1 = runOffline('glab', ['auth', 'status', '--hostname', 'gitlab.com'], baseEnv)
    const s1Alt = runOffline('glab', ['auth', 'status', '--hostname', 'alt.example.test'], baseEnv)
    const s1Tok = runOffline('glab', ['auth', 'status', '--hostname', 'gitlab.com'], { ...baseEnv, GITLAB_TOKEN: 'not-a-real-token-env' })
    if (s1.ok && /probe-glab-user/.test(s1.out) && s1Alt.ok && /probe-alt-user/.test(s1Alt.out) && !/probe-glab-user/.test(s1Tok.out)) {
      return 'glab auth status --hostname <host>'
    }

    // 2. glab config get user -h gitlab.com
    const s2 = runOffline('glab', ['config', 'get', 'user', '-h', 'gitlab.com'], baseEnv)
    const s2Alt = runOffline('glab', ['config', 'get', 'user', '-h', 'alt.example.test'], baseEnv)
    if (s2.ok && s2.out.trim() === 'probe-glab-user' && s2Alt.ok && s2Alt.out.trim() === 'probe-alt-user') {
      return 'glab config get user -h <host> (skip when GITLAB_TOKEN/GLAB_TOKEN set)'
    }

    // 3. config.yml (with GLAB_CONFIG_DIR, GITLAB_HOST, and GITLAB_TOKEN guard)
    const readGlabConfig = (host, env) => {
      if (env.GITLAB_TOKEN || env.GLAB_TOKEN) return null
      const targetHost = host || env.GITLAB_HOST || 'gitlab.com'
      const dir = env.GLAB_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'glab-cli')
      const file = path.join(dir, 'config.yml')
      if (!fs.existsSync(file)) return null
      return parseYamlUserForHost(fs.readFileSync(file, 'utf8'), targetHost)
    }
    if (
      readGlabConfig('gitlab.com', baseEnv) === 'probe-glab-user' &&
      readGlabConfig('', { ...baseEnv, GITLAB_HOST: 'alt.example.test' }) === 'probe-alt-user' &&
      readGlabConfig('gitlab.com', { ...baseEnv, GITLAB_TOKEN: 'not-a-real-token-env' }) === null
    ) {
      return 'read config.yml (GLAB_CONFIG_DIR / ~/.config/glab-cli/config.yml; unknown when GITLAB_TOKEN set)'
    }
    return 'none'
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

function runCliCheck() {
  if (DRY_RUN) {
    console.log('DRY-RUN CLI check 7: offline gh/glab account lookup (0 HTTP requests; skipped in dry-run)')
    return
  }
  const ghResult = checkGhOffline()
  const glabResult = checkGlabOffline()
  emitCheck('7', `gh ${ghResult}; glab ${glabResult}`)
}

async function runGuarded(labels, fn) {
  try {
    await fn()
  } catch (err) {
    if (DRY_RUN) return
    const info = formatSafeError(safeErrorInfo(err))
    for (const label of labels) {
      emitCheck(label, `not run: request failed (${info})`)
    }
  }
}

await runGuarded(['3'], runGitHubCheck)
await runGuarded(['4', '5'], runGitLabChecks)
await runGuarded(['bitbucket'], runBitbucketCheck)
await runGuarded(['7'], runCliCheck)

if (DRY_RUN) {
  console.log(`DRY-RUN total=${requestCount} (cap=${MAX_REQUESTS}, sent=0)`)
}
