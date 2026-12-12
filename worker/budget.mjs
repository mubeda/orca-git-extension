import { AsyncLocalStorage } from 'node:async_hooks'

export const BITBUCKET_HOURLY = 700

const RATE_LIMIT = /rate limit|secondary rate|abuse detection/i
const CLI_HTTP_429 = /\bHTTP\s+429\b|too many requests/i
const BASE_HOLD_MS = 60_000
const MAX_HOLD_MS = 15 * 60_000
const MAX_HOLD_STEP = 4
const MAX_TIMER_MS = 2_147_483_647
const MAX_IN_FLIGHT = 4
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const BUCKET_WINDOW = 60
const FLUSH_EVERY = 10
const UNFLUSHED_PAD = 9
const HOLDS_KEY = 'holds'
const COUNT_KEY = 'bb.count'

export class HoldError extends Error {
  constructor(host, until, scope = 'host') {
    const time = new Date(until).toLocaleTimeString()
    super(
      scope === 'search'
        ? `${host} asked Git Control to pause search requests. Search resumes at ${time}.`
        : `${host} asked Git Control to wait. Requests resume at ${time}.`
    )
    this.name = 'HoldError'
    this.host = host
    this.until = until
    this.scope = scope
  }
}

export class BudgetError extends Error {
  constructor(who, retryAt) {
    super(`Background request allowance reached. Requests resume at ${new Date(retryAt).toLocaleTimeString()}.`)
    this.name = 'BudgetError'
    this.who = who
    this.retryAt = retryAt
  }
}

function getHeader(headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') {
    const v = headers.get(name)
    return v == null ? null : String(v)
  }
  const target = name.toLowerCase()
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === target) {
      return headers[k] == null ? null : String(headers[k])
    }
  }
  return null
}

function parseRetryAfter(val, now) {
  if (val == null) return null
  const s = val.trim()
  if (!s) return null
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const ms = now + Math.round(Number(s) * 1000)
    return Number.isFinite(ms) && ms > now ? ms : null
  }
  const parsed = Date.parse(s)
  return Number.isFinite(parsed) && parsed > now ? parsed : null
}

function parseEpochSeconds(val, now) {
  if (val == null) return null
  const s = val.trim()
  if (!s || !/^\d+(?:\.\d+)?$/.test(s)) return null
  const ms = Number(s) * 1000
  return Number.isFinite(ms) && ms > now ? ms : null
}

function parseHttpDate(val, now) {
  if (val == null) return null
  const s = val.trim()
  if (!s) return null
  const ms = Date.parse(s)
  return Number.isFinite(ms) && ms > now ? ms : null
}

function extractUntil(headers, now) {
  return (
    parseRetryAfter(getHeader(headers, 'retry-after'), now) ??
    parseEpochSeconds(getHeader(headers, 'x-ratelimit-reset'), now) ??
    parseEpochSeconds(getHeader(headers, 'ratelimit-reset'), now) ??
    parseHttpDate(getHeader(headers, 'ratelimit-resettime'), now) ??
    null
  )
}

function isGithubSearch(headers, path) {
  const resource = getHeader(headers, 'x-ratelimit-resource')
  if (resource && resource.trim().toLowerCase() === 'search') return true
  return /^\/?search(?:\/|\?|$)/i.test(String(path || ''))
}

export function classifyLimit({ kind, status, headers, body = '', path = '', now = Date.now() } = {}) {
  if (status !== 429 && !(kind === 'github' && status === 403)) return null

  const remaining = getHeader(headers, 'x-ratelimit-remaining')
  const zeroRemaining = remaining !== null && remaining.trim() === '0'
  const retryAfter = getHeader(headers, 'retry-after')
  const hasRetryAfter = retryAfter !== null && retryAfter.trim() !== ''
  const text = typeof body === 'string' ? body : ''

  if (status === 403 && !zeroRemaining && !hasRetryAfter && !RATE_LIMIT.test(text)) {
    return null
  }

  const scope = kind === 'github' && isGithubSearch(headers, path) ? 'search' : 'host'
  return { until: extractUntil(headers, now), scope }
}

export function classifyCli({ kind, text = '', path = '', now = Date.now() } = {}) {
  const s = typeof text === 'string' ? text : ''
  const isLimit =
    RATE_LIMIT.test(s) ||
    CLI_HTTP_429.test(s) ||
    (kind === 'gitlab' && /\bretry later\b/i.test(s))
  if (!isLimit) return null
  const scope = kind === 'github' && /\bsearch\b/i.test(String(path || '')) ? 'search' : 'host'
  return { until: null, scope }
}

function emptyHostState() {
  return { until: 0, step: 0, searchUntil: 0, searchStep: 0 }
}

function normalizeHost(host) {
  return String(host || '')
    .trim()
    .toLowerCase()
    .replace(/:(?:80|443)$/, '')
}

function normalizeWho(who) {
  const s = String(who || '')
  const i = s.indexOf('|')
  if (i < 0) return normalizeHost(s)
  return `${s.slice(0, i)}|${normalizeHost(s.slice(i + 1))}`
}

export function createBudget({ now = () => Date.now(), storageGet, storageSet, log, onHoldChange } = {}) {
  const hostState = new Map() // host -> { until, step, searchUntil, searchStep }
  const timers = new Map() // `${host}|${scope}` -> Timeout
  const lanes = new Map() // host -> { inFlight, userQueue, bgQueue }
  const buckets = new Map() // who -> Map<minute, count>
  const pendingWrites = new Set()
  const bgCtx = new AsyncLocalStorage()
  let storageErrLogged = false
  let unflushed = 0
  let stopped = false

  function logStorageErr(op, key) {
    if (storageErrLogged) return
    storageErrLogged = true
    try {
      log?.(`budget: storage ${op} failed for ${key}`)
    } catch {}
  }

  function writeStorage(key, value) {
    if (stopped || typeof storageSet !== 'function') return Promise.resolve()
    let p
    try {
      p = Promise.resolve(storageSet(key, value)).catch(() => {
        logStorageErr('write', key)
      })
    } catch {
      logStorageErr('write', key)
      return Promise.resolve()
    }
    pendingWrites.add(p)
    p.finally(() => pendingWrites.delete(p))
    return p
  }

  function stateOf(host) {
    let s = hostState.get(host)
    if (!s) {
      s = emptyHostState()
      hostState.set(host, s)
    }
    return s
  }

  function clearHoldTimer(host, scope) {
    const key = `${host}|${scope}`
    const timer = timers.get(key)
    if (timer) {
      clearTimeout(timer)
      timers.delete(key)
    }
  }

  function armHoldTimer(host, scope, until) {
    clearHoldTimer(host, scope)
    if (stopped) return
    const delay = until - now()
    if (delay <= 0) return
    const key = `${host}|${scope}`
    const timer = setTimeout(() => {
      timers.delete(key)
      if (stopped) return
      const s = hostState.get(host)
      const cur = scope === 'search' ? s?.searchUntil || 0 : s?.until || 0
      if (cur > 0 && cur > now()) {
        armHoldTimer(host, scope, cur)
        return
      }
      _tick()
    }, Math.min(delay, MAX_TIMER_MS))
    timer.unref?.()
    timers.set(key, timer)
  }

  function persistHolds() {
    const t = now()
    const out = {}
    for (const [host, s] of hostState) {
      const hostActive = s.until > t
      const searchActive = s.searchUntil > t
      if (!hostActive && !searchActive) continue
      out[host] = {
        until: hostActive ? s.until : 0,
        step: hostActive ? s.step : 0,
        searchUntil: searchActive ? s.searchUntil : 0,
        searchStep: searchActive ? s.searchStep : 0
      }
    }
    writeStorage(HOLDS_KEY, out)
  }

  async function loadHolds() {
    let raw
    try {
      raw = await storageGet(HOLDS_KEY)
    } catch {
      logStorageErr('read', HOLDS_KEY)
      return
    }
    if (stopped || !raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const t = now()
    for (const [rawHost, v] of Object.entries(raw)) {
      if (!v || typeof v !== 'object') continue
      const host = normalizeHost(rawHost)
      if (!host) continue
      const until = typeof v.until === 'number' && Number.isFinite(v.until) && v.until > t ? v.until : 0
      const step = until > 0 && Number.isInteger(v.step) && v.step >= 0 ? Math.min(v.step, MAX_HOLD_STEP) : 0
      const searchUntil =
        typeof v.searchUntil === 'number' && Number.isFinite(v.searchUntil) && v.searchUntil > t ? v.searchUntil : 0
      const searchStep =
        searchUntil > 0 && Number.isInteger(v.searchStep) && v.searchStep >= 0 ? Math.min(v.searchStep, MAX_HOLD_STEP) : 0
      if (!until && !searchUntil) continue
      const s = stateOf(host)
      if (until > s.until) {
        s.until = until
        s.step = step
        armHoldTimer(host, 'host', until)
      }
      if (searchUntil > s.searchUntil) {
        s.searchUntil = searchUntil
        s.searchStep = searchStep
        armHoldTimer(host, 'search', searchUntil)
      }
    }
  }

  async function loadCounts() {
    let raw
    try {
      raw = await storageGet(COUNT_KEY)
    } catch {
      logStorageErr('read', COUNT_KEY)
      return
    }
    if (stopped || !raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const minMinute = Math.floor(now() / MINUTE_MS) - BUCKET_WINDOW
    for (const [rawWho, entries] of Object.entries(raw)) {
      if (!entries || typeof entries !== 'object') continue
      const who = normalizeWho(rawWho)
      let newest = -Infinity
      const kept = []
      for (const [k, v] of Object.entries(entries)) {
        const m = Number(k)
        const n = Number(v)
        if (!Number.isInteger(m) || m < minMinute || !Number.isFinite(n) || n <= 0) continue
        kept.push([m, n])
        if (m > newest) newest = m
      }
      if (kept.length === 0) continue
      let map = buckets.get(who)
      if (!map) {
        map = new Map()
        buckets.set(who, map)
      }
      for (const [m, n] of kept) {
        map.set(m, (map.get(m) || 0) + n)
      }
      map.set(newest, (map.get(newest) || 0) + UNFLUSHED_PAD)
    }
  }

  async function load() {
    if (typeof storageGet !== 'function') return
    await loadHolds()
    await loadCounts()
  }

  function noteLimit(rawHost, { until = null, scope = 'host' } = {}) {
    const host = normalizeHost(rawHost)
    const t = now()
    const s = stateOf(host)
    const isSearch = scope === 'search'
    const untilField = isSearch ? 'searchUntil' : 'until'
    const stepField = isSearch ? 'searchStep' : 'step'

    let target
    if (typeof until === 'number' && Number.isFinite(until) && until > t) {
      target = until
    } else {
      const step = s[stepField]
      const waitMs = Math.min(MAX_HOLD_MS, BASE_HOLD_MS * 2 ** step)
      s[stepField] = Math.min(step + 1, MAX_HOLD_STEP)
      target = t + waitMs
    }

    const effective = s[untilField] > t ? Math.max(s[untilField], target) : target
    s[untilField] = effective
    armHoldTimer(host, isSearch ? 'search' : 'host', effective)
    rejectHeldWaiters(host, isSearch ? 'search' : 'host', effective)
    persistHolds()
    if (!stopped) onHoldChange?.(host)
    return effective
  }

  function noteOk(rawHost, scope = 'host') {
    const s = hostState.get(normalizeHost(rawHost))
    if (!s) return
    if (scope === 'search') s.searchStep = 0
    else s.step = 0
  }

  function activeHold(rawHost, scope = 'host') {
    const s = hostState.get(normalizeHost(rawHost))
    if (!s) return null
    const t = now()
    const hostHold = s.until > t ? s.until : 0
    if (scope === 'search') {
      const searchHold = s.searchUntil > t ? s.searchUntil : 0
      if (searchHold > hostHold) return { until: searchHold, scope: 'search' }
    }
    return hostHold ? { until: hostHold, scope: 'host' } : null
  }

  function holdUntil(rawHost, scope = 'host') {
    return activeHold(rawHost, scope)?.until || 0
  }

  function holds() {
    const t = now()
    const list = []
    for (const [host, s] of hostState) {
      if (s.until > t) list.push({ host, scope: 'host', until: s.until })
      if (s.searchUntil > t) list.push({ host, scope: 'search', until: s.searchUntil })
    }
    return list
  }

  function _tick() {
    if (stopped) return
    const t = now()
    const changed = []
    for (const [host, s] of hostState) {
      let hostChanged = false
      if (s.until > 0 && s.until <= t) {
        s.until = 0
        clearHoldTimer(host, 'host')
        hostChanged = true
      }
      if (s.searchUntil > 0 && s.searchUntil <= t) {
        s.searchUntil = 0
        clearHoldTimer(host, 'search')
        hostChanged = true
      }
      if (hostChanged) changed.push(host)
    }
    if (changed.length > 0) {
      persistHolds()
      for (const host of changed) onHoldChange?.(host)
    }
  }

  function laneOf(host) {
    let lane = lanes.get(host)
    if (!lane) {
      lane = { inFlight: 0, userQueue: [], bgQueue: [] }
      lanes.set(host, lane)
    }
    return lane
  }

  function rejectHeldWaiters(host, heldScope, until) {
    const lane = lanes.get(host)
    if (!lane) return
    for (const key of ['userQueue', 'bgQueue']) {
      const q = lane[key]
      if (!q.length) continue
      const keep = []
      for (const w of q) {
        if (heldScope === 'host' || w.scope === heldScope) {
          const hold = activeHold(host, w.scope)
          w.reject(new HoldError(host, hold ? hold.until : until, hold ? hold.scope : heldScope))
        } else {
          keep.push(w)
        }
      }
      lane[key] = keep
    }
  }

  function pump(host) {
    const lane = lanes.get(host)
    if (!lane) return
    while (lane.inFlight < MAX_IN_FLIGHT) {
      const w = lane.userQueue.shift() || lane.bgQueue.shift()
      if (!w) break
      const hold = activeHold(host, w.scope)
      if (hold) {
        w.reject(new HoldError(host, hold.until, hold.scope))
        continue
      }
      lane.inFlight++
      w.resolve()
    }
    if (lane.inFlight === 0 && lane.userQueue.length === 0 && lane.bgQueue.length === 0) {
      lanes.delete(host)
    }
  }

  function release(host) {
    const lane = lanes.get(host)
    if (!lane) return
    lane.inFlight--
    pump(host)
  }

  function background(fn) {
    return bgCtx.run(true, fn)
  }

  function isBackground() {
    return bgCtx.getStore() === true
  }

  function inFlight(rawHost) {
    return lanes.get(normalizeHost(rawHost))?.inFlight ?? 0
  }

  function count(rawWho) {
    const who = normalizeWho(rawWho)
    const map = buckets.get(who)
    if (!map) return 0
    const minMinute = Math.floor(now() / MINUTE_MS) - BUCKET_WINDOW
    let total = 0
    for (const [m, n] of map) {
      if (m < minMinute) map.delete(m)
      else total += n
    }
    if (map.size === 0) buckets.delete(who)
    return total
  }

  function retryAtFor(rawWho, hourly) {
    const who = normalizeWho(rawWho)
    const curMin = Math.floor(now() / MINUTE_MS)
    const minMinute = curMin - BUCKET_WINDOW
    const map = buckets.get(who)
    if (!map) return (curMin + BUCKET_WINDOW + 1) * MINUTE_MS
    const active = []
    let total = 0
    for (const [m, n] of map) {
      if (m < minMinute) map.delete(m)
      else {
        active.push([m, n])
        total += n
      }
    }
    active.sort((a, b) => a[0] - b[0])
    let remaining = total
    for (const [m, n] of active) {
      remaining -= n
      if (remaining < hourly) return (m + BUCKET_WINDOW + 1) * MINUTE_MS
    }
    return (curMin + BUCKET_WINDOW + 1) * MINUTE_MS
  }

  function flush() {
    if (stopped) return Promise.resolve()
    const minMinute = Math.floor(now() / MINUTE_MS) - BUCKET_WINDOW
    const out = {}
    for (const [who, map] of buckets) {
      const obj = {}
      let hasAny = false
      for (const [m, n] of map) {
        if (m < minMinute) {
          map.delete(m)
        } else if (n > 0) {
          obj[m] = n
          hasAny = true
        }
      }
      if (hasAny) out[who] = obj
      else buckets.delete(who)
    }
    unflushed = 0
    return writeStorage(COUNT_KEY, out)
  }

  function recordCount(rawWho, hourly) {
    const who = normalizeWho(rawWho)
    const m = Math.floor(now() / MINUTE_MS)
    let map = buckets.get(who)
    if (!map) {
      map = new Map()
      buckets.set(who, map)
    }
    map.set(m, (map.get(m) || 0) + 1)
    unflushed++
    if (unflushed >= FLUSH_EVERY || count(who) >= hourly) {
      flush()
    }
  }

  async function stop() {
    if (stopped) {
      await Promise.allSettled([...pendingWrites])
      return
    }
    if (unflushed > 0) flush()
    stopped = true
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    await Promise.allSettled([...pendingWrites])
  }

  function plan({ who, hourly = BITBUCKET_HOURLY, demands = [] } = {}) {
    const out = {}
    if (!Array.isArray(demands) || demands.length === 0) return out
    const rateOf = (d) => (d.perCycle > 0 && d.base > 0 ? (HOUR_MS / d.base) * d.perCycle : 0)
    const kept = demands.filter((d) => d.keep)
    const other = demands.filter((d) => !d.keep)
    const keptRate = kept.reduce((acc, d) => acc + rateOf(d), 0)
    const otherRate = other.reduce((acc, d) => acc + rateOf(d), 0)

    if (keptRate + otherRate <= hourly) {
      for (const d of demands) out[d.id] = d.base
      return out
    }

    if (keptRate < hourly) {
      for (const d of kept) out[d.id] = d.base
      const rest = hourly - keptRate
      const stretch = otherRate / rest
      for (const d of other) {
        out[d.id] = d.perCycle > 0 ? Math.max(d.base, Math.ceil(d.base * stretch)) : d.base
      }
      return out
    }

    const stretch = (keptRate + otherRate) / hourly
    for (const d of demands) {
      out[d.id] = d.perCycle > 0 ? Math.max(d.base, Math.ceil(d.base * stretch)) : d.base
    }
    return out
  }

  async function run(rawHost, fn, { scope = 'host', who: rawWho, hourly } = {}) {
    const host = normalizeHost(rawHost)
    const who = typeof rawWho === 'string' && rawWho.length > 0 ? normalizeWho(rawWho) : ''
    const hold = activeHold(host, scope)
    if (hold) throw new HoldError(host, hold.until, hold.scope)

    const bg = isBackground()
    const trackHourly = bg && who.length > 0 && typeof hourly === 'number'
    if (trackHourly && count(who) >= hourly) {
      throw new BudgetError(who, retryAtFor(who, hourly))
    }

    const lane = laneOf(host)
    if (lane.inFlight < MAX_IN_FLIGHT) {
      lane.inFlight++
    } else {
      await new Promise((resolve, reject) => {
        const queue = bg ? lane.bgQueue : lane.userQueue
        queue.push({ scope, resolve, reject })
      })
      const holdNow = activeHold(host, scope)
      if (holdNow) {
        release(host)
        throw new HoldError(host, holdNow.until, holdNow.scope)
      }
      if (trackHourly && count(who) >= hourly) {
        release(host)
        throw new BudgetError(who, retryAtFor(who, hourly))
      }
    }

    if (trackHourly) recordCount(who, hourly)
    try {
      return await fn()
    } finally {
      release(host)
    }
  }

  return {
    load,
    noteLimit,
    noteOk,
    holdUntil,
    activeHold,
    holds,
    _tick,
    run,
    background,
    isBackground,
    inFlight,
    count,
    flush,
    stop,
    plan
  }
}
