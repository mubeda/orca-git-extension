import * as budgetMod from '../worker/budget.mjs'
const { classifyLimit, classifyCli, createBudget } = budgetMod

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

// Task 3.1: Recognise each service's limit answer

await check('3.1a gitlab 429 retry-after', () => {
  const r = classifyLimit({
    kind: 'gitlab',
    status: 429,
    headers: { 'retry-after': '30' },
    body: 'Retry later',
    path: '/api/v4/merge_requests',
    now: T0
  })
  assert(r && r.until === T0 + 30_000 && r.scope === 'host', `unexpected result: ${JSON.stringify(r)}`)
})

await check('3.1b gitlab 429 ratelimit-reset and ratelimit-resettime', () => {
  const resetSec = Math.floor(T0 / 1000) + 90
  const r1 = classifyLimit({
    kind: 'gitlab',
    status: 429,
    headers: { 'ratelimit-reset': String(resetSec) },
    body: 'Retry later',
    path: '/api/v4/projects/1/pipelines',
    now: T0
  })
  assert(r1 && r1.until === resetSec * 1000 && r1.scope === 'host', `ratelimit-reset: ${JSON.stringify(r1)}`)

  const futureDate = new Date(T0 + 45_000).toUTCString()
  const expectedMs = Date.parse(futureDate)
  const r2 = classifyLimit({
    kind: 'gitlab',
    status: 429,
    headers: { 'ratelimit-resettime': futureDate },
    body: 'Retry later',
    path: '/api/v4/projects/1/pipelines',
    now: T0
  })
  assert(r2 && r2.until === expectedMs && r2.scope === 'host', `ratelimit-resettime: ${JSON.stringify(r2)}`)
})

await check('3.1c github 403 remaining 0 with reset', () => {
  const resetSec = Math.floor(T0 / 1000) + 120
  const r = classifyLimit({
    kind: 'github',
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSec) },
    body: JSON.stringify({ message: 'API rate limit exceeded for user ID 1.' }),
    path: '/repos/o/r/pulls/1/reviews',
    now: T0
  })
  assert(r && r.until === resetSec * 1000 && r.scope === 'host', `unexpected: ${JSON.stringify(r)}`)
})

await check('3.1d github 403 search scope by header or path', () => {
  const resetSec = Math.floor(T0 / 1000) + 60
  const r1 = classifyLimit({
    kind: 'github',
    status: 403,
    headers: {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(resetSec),
      'x-ratelimit-resource': 'search'
    },
    body: JSON.stringify({ message: 'API rate limit exceeded' }),
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(r1 && r1.scope === 'search' && r1.until === resetSec * 1000, `by header: ${JSON.stringify(r1)}`)

  const r2 = classifyLimit({
    kind: 'github',
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSec) },
    body: JSON.stringify({ message: 'API rate limit exceeded' }),
    path: '/search/issues?q=is:pr',
    now: T0
  })
  assert(r2 && r2.scope === 'search' && r2.until === resetSec * 1000, `by path: ${JSON.stringify(r2)}`)
})

await check('3.1e github 403 secondary rate limit with retry-after', () => {
  const r = classifyLimit({
    kind: 'github',
    status: 403,
    headers: { 'retry-after': '60' },
    body: JSON.stringify({ message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }),
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(r && r.until === T0 + 60_000 && r.scope === 'host', `unexpected: ${JSON.stringify(r)}`)
})

await check('3.1f github 403 permission error is not a limit', () => {
  const r = classifyLimit({
    kind: 'github',
    status: 403,
    headers: {},
    body: JSON.stringify({ message: 'Resource not accessible by integration' }),
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(r === null, `expected null, got ${JSON.stringify(r)}`)
})

await check('3.1g github 200 without rate limit headers is not a limit', () => {
  const r = classifyLimit({
    kind: 'github',
    status: 200,
    headers: {},
    body: '[]',
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(r === null, `expected null, got ${JSON.stringify(r)}`)
})

await check('3.1h github 200 with remaining 0 is not a limit', () => {
  const r = classifyLimit({
    kind: 'github',
    status: 200,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(T0 / 1000) + 60) },
    body: '[]',
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(r === null, `expected null, got ${JSON.stringify(r)}`)
})

await check('3.1i bitbucket 429 without headers', () => {
  const r = classifyLimit({
    kind: 'bitbucket',
    status: 429,
    headers: {},
    body: 'Rate limit for this resource has been exceeded.',
    path: '/2.0/repositories/w/r/pullrequests',
    now: T0
  })
  assert(r && r.until === null && r.scope === 'host', `unexpected: ${JSON.stringify(r)}`)
})

await check('3.1j 500 is not a limit for any kind', () => {
  for (const kind of ['github', 'gitlab', 'bitbucket']) {
    const r = classifyLimit({
      kind,
      status: 500,
      headers: { 'retry-after': '60', 'x-ratelimit-remaining': '0' },
      body: 'rate limit exceeded',
      path: '/x',
      now: T0
    })
    assert(r === null, `${kind} 500 expected null, got ${JSON.stringify(r)}`)
  }
})

await check('3.1k header names matched case-insensitively for Headers and plain object', () => {
  const resetSec = Math.floor(T0 / 1000) + 120
  const rPlain = classifyLimit({
    kind: 'github',
    status: 403,
    headers: {
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Reset': String(resetSec),
      'X-RateLimit-Resource': 'Search'
    },
    body: '',
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(rPlain && rPlain.until === resetSec * 1000 && rPlain.scope === 'search', `plain: ${JSON.stringify(rPlain)}`)

  const hdrs = new Headers({
    'X-RateLimit-Remaining': '0',
    'X-RateLimit-Reset': String(resetSec),
    'X-RateLimit-Resource': 'SEARCH'
  })
  const rHeaders = classifyLimit({
    kind: 'github',
    status: 403,
    headers: hdrs,
    body: '',
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(rHeaders && rHeaders.until === resetSec * 1000 && rHeaders.scope === 'search', `Headers: ${JSON.stringify(rHeaders)}`)

  const glHdrs = new Headers({ 'Retry-After': '45' })
  const rGl = classifyLimit({
    kind: 'gitlab',
    status: 429,
    headers: glHdrs,
    body: 'Retry later',
    path: '/api/v4/merge_requests',
    now: T0
  })
  assert(rGl && rGl.until === T0 + 45_000 && rGl.scope === 'host', `Headers gitlab: ${JSON.stringify(rGl)}`)
})

await check('3.1l long retry-after kept whole and past reset gives null', () => {
  const rLong = classifyLimit({
    kind: 'gitlab',
    status: 429,
    headers: { 'retry-after': '7200' },
    body: 'Retry later',
    path: '/api/v4/merge_requests',
    now: T0
  })
  assert(rLong && rLong.until === T0 + 7_200_000 && rLong.scope === 'host', `long: ${JSON.stringify(rLong)}`)

  const pastSec = Math.floor(T0 / 1000) - 30
  const rPast = classifyLimit({
    kind: 'github',
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(pastSec) },
    body: 'API rate limit exceeded',
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(rPast && rPast.until === null && rPast.scope === 'host', `past: ${JSON.stringify(rPast)}`)
})

await check('3.1m classifyCli for gh output', () => {
  const rHost = classifyCli({
    kind: 'github',
    text: 'gh: API rate limit exceeded (HTTP 403)\nHTTP 403: API rate limit exceeded',
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(rHost && rHost.until === null && rHost.scope === 'host', `host: ${JSON.stringify(rHost)}`)

  const rSearch = classifyCli({
    kind: 'github',
    text: 'HTTP 403: API rate limit exceeded',
    path: 'search prs',
    now: T0
  })
  assert(rSearch && rSearch.until === null && rSearch.scope === 'search', `search: ${JSON.stringify(rSearch)}`)

  const rNotFound = classifyCli({
    kind: 'github',
    text: 'HTTP 404: Not Found',
    path: '/repos/o/r/pulls',
    now: T0
  })
  assert(rNotFound === null, `404: ${JSON.stringify(rNotFound)}`)
})

function memStorage() {
  const map = new Map()
  return {
    map,
    storageGet: async (k) => (map.has(k) ? structuredClone(map.get(k)) : undefined),
    storageSet: async (k, v) => {
      map.set(k, structuredClone(v))
    }
  }
}

// Task 3.2: Holds per host, kept across a restart

await check('3.2a named time', () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const end = b.noteLimit('gitlab.example.test', { until: t + 30_000 })
  assert(end === t + 30_000, `expected ${t + 30_000}, got ${end}`)
  assert(b.holdUntil('gitlab.example.test') === t + 30_000, 'holdUntil during hold')
  const list = b.holds()
  assert(list.length === 1 && list[0].host === 'gitlab.example.test' && list[0].scope === 'host' && list[0].until === t + 30_000, `holds: ${JSON.stringify(list)}`)
  t += 30_000
  assert(b.holdUntil('gitlab.example.test') === 0, 'holdUntil after end should be 0')
  assert(b.holds().length === 0, 'holds after end should be empty')
})

await check('3.2b doubling', () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const expected = [60, 120, 240, 480, 900, 900]
  for (let i = 0; i < expected.length; i++) {
    const end = b.noteLimit('api.bitbucket.test', { until: null })
    const gotSec = (end - t) / 1000
    assert(gotSec === expected[i], `step ${i}: expected ${expected[i]}s, got ${gotSec}s`)
    t = end + 1000
  }
})

await check('3.2c reset', () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const end1 = b.noteLimit('api.bitbucket.test', { until: null })
  assert(end1 - t === 60_000, 'first hold 60s')
  t = end1 + 1000
  const end2 = b.noteLimit('api.bitbucket.test', { until: null })
  assert(end2 - t === 120_000, 'second hold 120s')
  t = end2 + 1000
  b.noteOk('api.bitbucket.test')
  const end3 = b.noteLimit('api.bitbucket.test', { until: null })
  assert(end3 - t === 60_000, `after noteOk expected 60s, got ${(end3 - t) / 1000}s`)
})

await check('3.2d search only', () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const until = t + 60_000
  b.noteLimit('github.test', { until, scope: 'search' })
  assert(b.holdUntil('github.test', 'search') === until, 'search hold active')
  assert(b.holdUntil('github.test') === 0, 'host hold should remain 0')
  const list = b.holds()
  assert(list.length === 1 && list[0].scope === 'search' && list[0].until === until, `holds: ${JSON.stringify(list)}`)
})

await check('3.2e host covers search', () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const until = t + 120_000
  b.noteLimit('github.test', { until, scope: 'host' })
  assert(b.holdUntil('github.test') === until, 'host hold active')
  assert(b.holdUntil('github.test', 'search') === until, 'host hold should cover search')
})

await check('3.2f restart', async () => {
  let t = T0
  const st = memStorage()
  const b1 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
  await b1.load()
  const end1 = b1.noteLimit('api.bitbucket.test', { until: null })
  assert(end1 === t + 60_000, 'first hold 60s')

  t += 10_000
  const b2 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
  await b2.load()
  assert(b2.holdUntil('api.bitbucket.test') === end1, `reloaded holdUntil: ${b2.holdUntil('api.bitbucket.test')} vs ${end1}`)

  t = end1 + 1000
  const end2 = b2.noteLimit('api.bitbucket.test', { until: null })
  assert(end2 - t === 120_000, `reloaded doubling step expected 120s, got ${(end2 - t) / 1000}s`)
})

await check('3.2g ended holds are not loaded', async () => {
  let t = T0
  const st = memStorage()
  const b1 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
  b1.noteLimit('gitlab.example.test', { until: t + 30_000 })
  b1.noteLimit('other.example.test', { until: t + 120_000 })

  t += 60_000
  const b2 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
  await b2.load()
  assert(b2.holdUntil('gitlab.example.test') === 0, 'ended hold must not be loaded')
  assert(b2.holdUntil('other.example.test') === T0 + 120_000, 'active hold should be loaded')
  assert(b2.holds().length === 1, 'only active hold in holds()')

  // Writing again should prune ended holds from storage
  b2.noteLimit('third.example.test', { until: t + 10_000 })
  const saved = st.map.get('holds')
  assert(saved && !('gitlab.example.test' in saved), `ended hold should be pruned: ${JSON.stringify(saved)}`)
})

await check('3.2h no storage', async () => {
  let t = T0
  const b = createBudget({
    now: () => t,
    storageGet: async () => undefined,
    storageSet: async () => {}
  })
  await b.load()
  const e1 = b.noteLimit('h1.test', { until: t + 30_000 })
  assert(b.holdUntil('h1.test') === e1, 'named hold works')
  t = e1 + 1000
  assert(b.holdUntil('h1.test') === 0, 'named hold expires')
  const e2 = b.noteLimit('h2.test', { until: null })
  assert(e2 - t === 60_000, 'doubling 1')
  t = e2 + 1000
  const e3 = b.noteLimit('h2.test', { until: null })
  assert(e3 - t === 120_000, 'doubling 2')
  t = e3 + 1000
  b.noteOk('h2.test')
  const e4 = b.noteLimit('h2.test', { until: null })
  assert(e4 - t === 60_000, 'reset after noteOk')
  b.noteLimit('h3.test', { until: t + 10_000, scope: 'search' })
  assert(b.holdUntil('h3.test', 'search') === t + 10_000 && b.holdUntil('h3.test') === 0, 'search scope works')
})

await check('3.2i two hosts', () => {
  let t = T0
  const b = createBudget({ now: () => t })
  b.noteLimit('host-a.test', { until: t + 60_000 })
  assert(b.holdUntil('host-a.test') === t + 60_000, 'host A held')
  assert(b.holdUntil('host-b.test') === 0, 'host B not held')
})

await check('3.2j change callback', () => {
  let t = T0
  const calls = []
  const b = createBudget({ now: () => t, onHoldChange: (h) => calls.push(h) })
  b.noteLimit('host-a.test', { until: t + 30_000 })
  assert(calls.length === 1 && calls[0] === 'host-a.test', `after start: ${JSON.stringify(calls)}`)
  t += 15_000
  b._tick()
  assert(calls.length === 1, `before end should not fire again: ${JSON.stringify(calls)}`)
  t += 15_000
  b._tick()
  assert(calls.length === 2 && calls[1] === 'host-a.test', `at end should fire once: ${JSON.stringify(calls)}`)
  t += 10_000
  b._tick()
  assert(calls.length === 2, `subsequent tick should not fire again: ${JSON.stringify(calls)}`)
})

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// Task 3.3: The gate

await check('3.3a hold blocks', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const until = t + 60_000
  b.noteLimit('gitlab.example.test', { until })

  let called = 0
  let err1 = null
  try {
    await b.run('gitlab.example.test', async () => {
      called++
      return 'ok'
    })
  } catch (e) {
    err1 = e
  }
  assert(called === 0, 'fn should not be called during hold (plain)')
  assert(err1 instanceof budgetMod.HoldError, `expected HoldError, got ${err1}`)
  assert(err1.host === 'gitlab.example.test' && err1.until === until && err1.scope === 'host', `bad fields: ${err1.host} ${err1.until} ${err1.scope}`)
  assert(err1.message.includes('gitlab.example.test'), `message missing host: ${err1.message}`)
  assert(err1.message === `gitlab.example.test asked Git Control to wait. Requests resume at ${new Date(until).toLocaleTimeString()}.`, `message: ${err1.message}`)

  let err2 = null
  try {
    await b.background(() =>
      b.run('gitlab.example.test', async () => {
        called++
        return 'ok'
      })
    )
  } catch (e) {
    err2 = e
  }
  assert(called === 0, 'fn should not be called during hold (background)')
  assert(err2 instanceof budgetMod.HoldError && err2.host === 'gitlab.example.test' && err2.until === until, 'background HoldError mismatch')
})

await check('3.3b four in flight', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const gates = Array.from({ length: 10 }, () => deferred())
  let started = 0
  let maxSeen = 0
  const promises = gates.map((g, i) =>
    b.run('host.test', async () => {
      started++
      const cur = b.inFlight('host.test')
      if (cur > maxSeen) maxSeen = cur
      await g.promise
      return i
    })
  )

  assert(started === 4, `expected 4 started, got ${started}`)
  assert(b.inFlight('host.test') === 4, `expected inFlight 4, got ${b.inFlight('host.test')}`)

  gates[0].resolve()
  const r0 = await promises[0]
  assert(r0 === 0, 'first resolved')
  assert(started === 5, `after resolving one expected 5 started, got ${started}`)
  assert(b.inFlight('host.test') === 4, `inFlight should still be 4, got ${b.inFlight('host.test')}`)

  for (let i = 1; i < 10; i++) gates[i].resolve()
  const results = await Promise.all(promises)
  assert(results.length === 10 && results[9] === 9, 'all 10 resolved')
  assert(maxSeen === 4, `highest inFlight seen expected 4, got ${maxSeen}`)
  assert(b.inFlight('host.test') === 0, `final inFlight expected 0, got ${b.inFlight('host.test')}`)
})

await check('3.3c hosts are separate', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const gatesA = Array.from({ length: 4 }, () => deferred())
  const psA = gatesA.map((g) => b.run('host-a.test', () => g.promise))
  assert(b.inFlight('host-a.test') === 4, 'host A has 4 in flight')

  let bRan = false
  const resB = await b.run('host-b.test', async () => {
    bRan = true
    return 'b-ok'
  })
  assert(bRan && resB === 'b-ok', 'host B should run immediately without delay')
  for (const g of gatesA) g.resolve()
  await Promise.all(psA)
})

await check('3.3d user first', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const gates = Array.from({ length: 4 }, () => deferred())
  const ps = gates.map((g) => b.run('host.test', () => g.promise))

  const order = []
  const bg1 = b.background(() =>
    b.run('host.test', async () => {
      order.push('bg1')
    })
  )
  const bg2 = b.background(() =>
    b.run('host.test', async () => {
      order.push('bg2')
    })
  )
  const user1 = b.run('host.test', async () => {
    order.push('user1')
  })

  assert(order.length === 0, 'queued calls should not start yet')
  gates[0].resolve()
  await user1
  assert(order[0] === 'user1', `expected user1 first, got ${JSON.stringify(order)}`)
  for (let i = 1; i < 4; i++) gates[i].resolve()
  await Promise.all([...ps, bg1, bg2])
  assert(JSON.stringify(order) === JSON.stringify(['user1', 'bg1', 'bg2']), `expected user1,bg1,bg2, got ${JSON.stringify(order)}`)
})

await check('3.3e a rejection frees the slot', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const gates = Array.from({ length: 4 }, () => deferred())
  const ps = gates.map((g) => b.run('host.test', () => g.promise))
  let fifthRan = false
  const p5 = b.run('host.test', async () => {
    fifthRan = true
    return 'fifth'
  })
  assert(!fifthRan, 'fifth queued')
  gates[0].reject(new Error('boom'))
  let caught = null
  try {
    await ps[0]
  } catch (e) {
    caught = e
  }
  assert(caught && caught.message === 'boom', 'rejection propagated')
  await Promise.resolve()
  await Promise.resolve()
  assert(fifthRan, 'fifth did not start after rejection should have freed slot')
  const r5 = await p5
  assert(r5 === 'fifth', 'fifth resolved after rejection freed slot')
  for (let i = 1; i < 4; i++) gates[i].resolve()
  await Promise.all(ps.slice(1))
  assert(b.inFlight('host.test') === 0, 'inFlight back to 0')
})

await check('3.3f hold empties the queue', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const gates = Array.from({ length: 4 }, () => deferred())
  let triggerLimit
  const p0 = b.run('host.test', async () => {
    await new Promise((res) => {
      triggerLimit = () => {
        b.noteLimit('host.test', { until: t + 60_000 })
        res()
      }
    })
    await gates[0].promise
    return 'p0'
  })
  const ps = [p0, ...gates.slice(1).map((g) => b.run('host.test', () => g.promise))]

  let queuedStarted = 0
  const queued = Array.from({ length: 3 }, () =>
    b.run('host.test', async () => {
      queuedStarted++
      return 'bad'
    })
  )

  triggerLimit()
  const settled = await Promise.allSettled(queued)
  assert(queuedStarted === 0, `queued fns must never start, got ${queuedStarted}`)
  for (const s of settled) {
    assert(s.status === 'rejected' && s.reason instanceof budgetMod.HoldError, `expected HoldError rejection, got ${JSON.stringify(s)}`)
  }
  for (const g of gates) g.resolve()
  await Promise.all(ps)
  assert(b.inFlight('host.test') === 0, 'inFlight back to 0')
})

await check('3.3g search scope', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  b.noteLimit('github.test', { until: t + 60_000, scope: 'search' })
  let searchCalled = 0
  let searchErr = null
  try {
    await b.run(
      'github.test',
      async () => {
        searchCalled++
      },
      { scope: 'search' }
    )
  } catch (e) {
    searchErr = e
  }
  assert(searchCalled === 0 && searchErr instanceof budgetMod.HoldError && searchErr.scope === 'search', 'search call rejected')

  let hostCalled = 0
  const r = await b.run('github.test', async () => {
    hostCalled++
    return 'host-ok'
  })
  assert(hostCalled === 1 && r === 'host-ok', 'non-search call allowed during search hold')
})

await check('3.3h background flag', async () => {
  const b = createBudget()
  assert(b.isBackground() === false, 'false outside')
  const inside = await b.background(async () => {
    assert(b.isBackground() === true, 'true before await')
    await Promise.resolve()
    assert(b.isBackground() === true, 'true after await')
    return 'done'
  })
  assert(inside === 'done', 'return value preserved')
  assert(b.isBackground() === false, 'false again outside')
})

await check('3.3i synchronous throw in fn frees slot', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const gates = Array.from({ length: 3 }, () => deferred())
  const ps = gates.map((g) => b.run('host.test', () => g.promise))

  const pThrow = b.run('host.test', () => {
    throw new Error('sync fail')
  })
  let err = null
  try {
    await pThrow
  } catch (e) {
    err = e
  }
  assert(err && err.message === 'sync fail', `expected sync fail, got ${err}`)
  assert(b.inFlight('host.test') === 3, `expected 3 in flight after sync throw, got ${b.inFlight('host.test')}`)

  let ran = false
  await b.run('host.test', async () => {
    ran = true
  })
  assert(ran, 'next call ran in freed slot')
  for (const g of gates) g.resolve()
  await Promise.all(ps)
  assert(b.inFlight('host.test') === 0, 'inFlight back to 0')
})

// Task 3.4: Bitbucket's hourly count

const HOUR_MS = 3_600_000
const MIN_MS = 60_000

function simulateHour(demands, plan) {
  let total = 0
  for (const d of demands) {
    const interval = plan[d.id]
    assert(typeof interval === 'number' && interval > 0, `invalid interval for ${d.id}: ${interval}`)
    for (let t = interval; t <= HOUR_MS; t += interval) {
      total += d.perCycle
    }
  }
  return total
}

await check('3.4a count rolls', async () => {
  const baseMin = Math.floor(T0 / MIN_MS) * MIN_MS
  let t = baseMin + 59_000 // minute 0 second 59
  const b = createBudget({ now: () => t })
  const who = 'local|api.bitbucket.test'

  for (let i = 0; i < 10; i++) {
    await b.background(() => b.run('api.bitbucket.test', async () => i, { who, hourly: 700 }))
  }
  t = baseMin + 30 * MIN_MS // minute 30
  for (let i = 0; i < 5; i++) {
    await b.background(() => b.run('api.bitbucket.test', async () => i, { who, hourly: 700 }))
  }

  t = baseMin + 60 * MIN_MS // minute 60 second 0
  assert(b.count(who) === 15, `at minute 60s0 expected 15, got ${b.count(who)}`)
  t = baseMin + 61 * MIN_MS // minute 61
  assert(b.count(who) === 5, `at minute 61 expected 5, got ${b.count(who)}`)
})

await check('3.4b refused at the limit', async () => {
  assert(budgetMod.BITBUCKET_HOURLY === 700, `BITBUCKET_HOURLY expected 700, got ${budgetMod.BITBUCKET_HOURLY}`)
  const baseMin = Math.floor(T0 / MIN_MS) * MIN_MS
  const firstAt = baseMin + 12_000
  let t = firstAt
  const b = createBudget({ now: () => t })
  const who = 'local|api.bitbucket.test'

  for (let i = 0; i < 700; i++) {
    await b.background(() => b.run('api.bitbucket.test', async () => i, { who, hourly: budgetMod.BITBUCKET_HOURLY }))
  }
  assert(b.count(who) === 700, `expected count 700, got ${b.count(who)}`)

  let called = 0
  let err = null
  try {
    await b.background(() =>
      b.run(
        'api.bitbucket.test',
        async () => {
          called++
        },
        { who, hourly: budgetMod.BITBUCKET_HOURLY }
      )
    )
  } catch (e) {
    err = e
  }
  assert(called === 0, 'fn must not be called at limit')
  assert(err instanceof budgetMod.BudgetError, `expected BudgetError, got ${err}`)
  assert(
    err.retryAt >= firstAt + HOUR_MS && err.retryAt <= firstAt + HOUR_MS + MIN_MS,
    `retryAt ${err.retryAt} not within 1 min after ${firstAt + HOUR_MS}`
  )
})

await check('3.4c user call passes', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const who = 'local|api.bitbucket.test'

  for (let i = 0; i < 700; i++) {
    await b.background(() => b.run('api.bitbucket.test', async () => i, { who, hourly: 700 }))
  }
  let ran = false
  const res = await b.run(
    'api.bitbucket.test',
    async () => {
      ran = true
      return 'user-ok'
    },
    { who, hourly: 700 }
  )
  assert(ran && res === 'user-ok', 'user call should pass at limit')
  assert(b.count(who) === 700, `user call must not be counted, got ${b.count(who)}`)
})

await check('3.4d another machine and another host have their own count', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const who1 = 'local|api.bitbucket.test'
  const who2 = 'ssh-box|api.bitbucket.test'
  const who3 = 'local|other.bitbucket.test'

  for (let i = 0; i < 5; i++) {
    await b.background(() => b.run('api.bitbucket.test', async () => i, { who: who1, hourly: 700 }))
  }
  for (let i = 0; i < 3; i++) {
    await b.background(() => b.run('api.bitbucket.test', async () => i, { who: who2, hourly: 700 }))
  }
  for (let i = 0; i < 2; i++) {
    await b.background(() => b.run('other.bitbucket.test', async () => i, { who: who3, hourly: 700 }))
  }
  assert(b.count(who1) === 5, `who1 expected 5, got ${b.count(who1)}`)
  assert(b.count(who2) === 3, `who2 expected 3, got ${b.count(who2)}`)
  assert(b.count(who3) === 2, `who3 expected 2, got ${b.count(who3)}`)
})

await check('3.4e restart', async () => {
  const baseMin = Math.floor(T0 / MIN_MS) * MIN_MS
  const who = 'local|api.bitbucket.test'

  // Part 1: 700 calls, restart still refuses next background call
  {
    let t = baseMin
    const st = memStorage()
    const b1 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
    await b1.load()
    for (let i = 0; i < 700; i++) {
      await b1.background(() => b1.run('api.bitbucket.test', async () => i, { who, hourly: 700 }))
    }

    t += 5_000
    const b2 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
    await b2.load()
    let err = null
    try {
      await b2.background(() => b2.run('api.bitbucket.test', async () => 'no', { who, hourly: 700 }))
    } catch (e) {
      err = e
    }
    assert(err instanceof budgetMod.BudgetError, `after restart at 700 expected BudgetError, got ${err}`)
  }

  // Part 2: 695 calls with last write at 690 restores 699
  {
    let t = baseMin
    const st = memStorage()
    const b1 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
    await b1.load()
    for (let i = 0; i < 695; i++) {
      await b1.background(() => b1.run('api.bitbucket.test', async () => i, { who, hourly: 700 }))
    }

    t += 5_000
    const b2 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
    await b2.load()
    assert(b2.count(who) === 699, `expected restored count 699, got ${b2.count(who)}`)
  }

  // Part 3: buckets older than 61 minutes are not restored
  {
    let t = baseMin
    const st = memStorage()
    const b1 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
    await b1.load()
    for (let i = 0; i < 10; i++) {
      await b1.background(() => b1.run('api.bitbucket.test', async () => i, { who, hourly: 700 }))
    }

    t = baseMin + 61 * MIN_MS
    const b2 = createBudget({ now: () => t, storageGet: st.storageGet, storageSet: st.storageSet })
    await b2.load()
    assert(b2.count(who) === 0, `buckets older than 61 min should not be restored, got ${b2.count(who)}`)
  }
})

await check('3.4f thirty repositories', () => {
  const b = createBudget()
  const p1 = b.plan({
    who: 'local|api.bitbucket.test',
    demands: [{ id: 'inbox', base: 180_000, perCycle: 31 }]
  })
  assert(p1.inbox === 180_000, `expected 180000, got ${p1.inbox}`)

  const demands2 = [{ id: 'inbox', base: 180_000, perCycle: 62 }]
  const p2 = b.plan({ who: 'local|api.bitbucket.test', demands: demands2 })
  assert(p2.inbox >= 318_858, `expected >= 318858, got ${p2.inbox}`)
  const sent = simulateHour(demands2, p2)
  assert(sent <= 700, `simulated hour sent ${sent} > 700`)
})

await check('3.4g not enough for everything', () => {
  const b = createBudget()
  const demands = [
    { id: 'watch', base: 60_000, perCycle: 3, keep: true },
    { id: 'inbox', base: 180_000, perCycle: 31 }
  ]
  const p = b.plan({ who: 'local|api.bitbucket.test', demands })
  assert(p.watch === 60_000, `watch should stay 60000, got ${p.watch}`)
  assert(p.inbox > 180_000, `inbox should be lengthened beyond 180000, got ${p.inbox}`)
  const sent = simulateHour(demands, p)
  assert(sent <= 700, `simulated hour sent ${sent} > 700`)
})

await check('3.4h two watches share the allowance', () => {
  const b = createBudget()
  // Case 1: two kept demands that fit with an inbox that stretches
  const demands1 = [
    { id: 'w1', base: 60_000, perCycle: 3, keep: true },
    { id: 'w2', base: 60_000, perCycle: 3, keep: true },
    { id: 'inbox', base: 180_000, perCycle: 31 }
  ]
  const p1 = b.plan({ who: 'local|api.bitbucket.test', demands: demands1 })
  assert(p1.w1 === 60_000 && p1.w2 === 60_000, `both watches should keep base: ${JSON.stringify(p1)}`)
  assert(simulateHour(demands1, p1) <= 700, `case 1 sent ${simulateHour(demands1, p1)} > 700`)

  // Case 2: two kept demands alone exceed 700/hr and are stretched by one common factor
  const demands2 = [
    { id: 'w1', base: 60_000, perCycle: 7, keep: true },
    { id: 'w2', base: 60_000, perCycle: 7, keep: true }
  ]
  const p2 = b.plan({ who: 'local|api.bitbucket.test', demands: demands2 })
  assert(p2.w1 > 60_000 && p2.w1 === p2.w2, `both heavy watches stretched equally: ${JSON.stringify(p2)}`)
  assert(simulateHour(demands2, p2) <= 700, `case 2 sent ${simulateHour(demands2, p2)} > 700`)
})

// K7: host case and default port normalization
await check('K7 host case and default port normalization', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const until = t + 60_000
  b.noteLimit('CI.Example.Test:443', { until })
  assert(b.holdUntil('ci.example.test') === until, `lowercase holdUntil expected ${until}, got ${b.holdUntil('ci.example.test')}`)
  assert(b.holdUntil('CI.EXAMPLE.TEST:80') === until, 'default port 80 should normalize to same host')
  assert(b.holdUntil('ci.example.test:8443') === 0, 'non-default port 8443 must stay separate')

  // Gate sharing across case / default port
  const gates = Array.from({ length: 4 }, () => deferred())
  const ps = [
    b.run('Gate.Example.Test', () => gates[0].promise),
    b.run('gate.example.test:443', () => gates[1].promise),
    b.run('GATE.EXAMPLE.TEST:80', () => gates[2].promise),
    b.run('gate.example.test', () => gates[3].promise)
  ]
  assert(b.inFlight('gate.example.test') === 4, `expected 4 inFlight on normalized host, got ${b.inFlight('gate.example.test')}`)
  let fifthStarted = false
  const p5 = b.run('GATE.EXAMPLE.TEST', async () => {
    fifthStarted = true
  })
  assert(!fifthStarted, 'fifth call on differently-cased host should wait behind 4 in flight')
  for (const g of gates) g.resolve()
  await Promise.all([...ps, p5])
  assert(fifthStarted, 'fifth started after slot freed')

  // Bitbucket count sharing across case / default port
  await b.background(() => b.run('Api.Bitbucket.Test:443', async () => 1, { who: 'local|Api.Bitbucket.Test:443', hourly: 700 }))
  await b.background(() => b.run('api.bitbucket.test', async () => 2, { who: 'local|api.bitbucket.test', hourly: 700 }))
  assert(b.count('local|api.bitbucket.test') === 2, `expected count 2, got ${b.count('local|api.bitbucket.test')}`)
  assert(b.count('local|API.BITBUCKET.TEST:443') === 2, `expected count 2 upper, got ${b.count('local|API.BITBUCKET.TEST:443')}`)
})

// K9: stop cancels timers, settles pending writes, and writes nothing afterward
await check('K9 budget.stop cancels timers and stops writes', async () => {
  const writes = []
  let resolveWrite = null
  const st = new Map()
  const b = createBudget({
    storageGet: async (k) => st.get(k),
    storageSet: (k, v) =>
      new Promise((res) => {
        const finish = () => {
          writes.push({ k, v: structuredClone(v) })
          st.set(k, structuredClone(v))
          res()
        }
        if (resolveWrite === null) {
          resolveWrite = finish
        } else {
          setTimeout(finish, 5)
        }
      })
  })
  const realUntil = Date.now() + 40
  b.noteLimit('host.test', { until: realUntil })
  assert(writes.length === 0, 'first write should still be pending')

  const stopP = b.stop()
  let stopDone = false
  stopP.then(() => (stopDone = true))
  await Promise.resolve()
  assert(!stopDone, 'stop() must wait for pending write to settle')
  resolveWrite()
  await stopP
  assert(stopDone && writes.length === 1, 'stop() resolved after pending write settled')

  // Simulate a newer worker writing a longer hold
  st.set('holds', { 'host.test': { until: Date.now() + 60_000, step: 0, searchUntil: 0, searchStep: 0 } })
  const countAtStop = writes.length

  // Wait past the old 40ms timer expiry, plus explicit _tick/flush/noteLimit calls
  await new Promise((r) => setTimeout(r, 80))
  b._tick()
  await b.flush()
  b.noteLimit('host.test', { until: Date.now() + 10_000 })
  await new Promise((r) => setTimeout(r, 20))
  assert(writes.length === countAtStop, `expected no writes after stop(), got ${writes.length - countAtStop}`)
  assert(st.get('holds')['host.test'].until > Date.now() + 30_000, 'newer worker hold in storage must stay intact')
})

// H1: HoldError message and scope follow the hold that refused the request (both scopes and both holds at once)
await check('H1 HoldError message and scope follow the refusing hold', async () => {
  let t = T0
  const b = createBudget({ now: () => t })
  const fmt = (ms) => new Date(ms).toLocaleTimeString()
  const runErr = async (host, scope) => {
    try {
      await b.run(host, async () => 'ok', { scope })
      return null
    } catch (e) {
      return e
    }
  }

  // 1. Search-only hold: search call gets search scope and search wording
  const searchOnly = t + 60_000
  b.noteLimit('search-only.test', { until: searchOnly, scope: 'search' })
  const eSearch = await runErr('search-only.test', 'search')
  assert(
    eSearch instanceof budgetMod.HoldError &&
      eSearch.host === 'search-only.test' &&
      eSearch.until === searchOnly &&
      eSearch.scope === 'search' &&
      eSearch.message === `search-only.test asked Git Control to pause search requests. Search resumes at ${fmt(searchOnly)}.`,
    `search-only HoldError mismatch: scope=${eSearch?.scope} until=${eSearch?.until} msg=${eSearch?.message}`
  )

  // 2. Host-only hold: search call gets host scope and host-wide wording with host hold's time
  const hostOnly = t + 120_000
  b.noteLimit('host-only.test', { until: hostOnly, scope: 'host' })
  const eHostOnSearch = await runErr('host-only.test', 'search')
  assert(
    eHostOnSearch instanceof budgetMod.HoldError &&
      eHostOnSearch.host === 'host-only.test' &&
      eHostOnSearch.until === hostOnly &&
      eHostOnSearch.scope === 'host' &&
      eHostOnSearch.message === `host-only.test asked Git Control to wait. Requests resume at ${fmt(hostOnly)}.`,
    `host-only on search HoldError mismatch: scope=${eHostOnSearch?.scope} until=${eHostOnSearch?.until} msg=${eHostOnSearch?.message}`
  )

  // 3. Queued search waiter rejected when a host-wide hold lands gets host scope and host-wide wording
  const gates = Array.from({ length: 4 }, () => deferred())
  const inflight = gates.map((g) => b.run('queued-host.test', () => g.promise))
  const queuedSearch = b.run('queued-host.test', async () => 'never', { scope: 'search' }).then(
    () => null,
    (e) => e
  )
  const queuedHostUntil = t + 90_000
  b.noteLimit('queued-host.test', { until: queuedHostUntil, scope: 'host' })
  const eQueued = await queuedSearch
  for (const g of gates) g.resolve()
  await Promise.all(inflight)
  assert(
    eQueued instanceof budgetMod.HoldError &&
      eQueued.scope === 'host' &&
      eQueued.until === queuedHostUntil &&
      eQueued.message === `queued-host.test asked Git Control to wait. Requests resume at ${fmt(queuedHostUntil)}.`,
    `queued search rejected by host hold mismatch: scope=${eQueued?.scope} until=${eQueued?.until} msg=${eQueued?.message}`
  )

  // 4. Both holds at once: host hold longer than search hold -> both scopes get host hold and host-wide time
  const bothHostLong = t + 150_000
  const bothSearchShort = t + 60_000
  b.noteLimit('both-a.test', { until: bothHostLong, scope: 'host' })
  b.noteLimit('both-a.test', { until: bothSearchShort, scope: 'search' })
  const eBothAHost = await runErr('both-a.test', 'host')
  const eBothASearch = await runErr('both-a.test', 'search')
  for (const [label, e] of [
    ['host', eBothAHost],
    ['search', eBothASearch]
  ]) {
    assert(
      e instanceof budgetMod.HoldError &&
        e.scope === 'host' &&
        e.until === bothHostLong &&
        e.message === `both-a.test asked Git Control to wait. Requests resume at ${fmt(bothHostLong)}.`,
      `both-a (${label}) mismatch: scope=${e?.scope} until=${e?.until} msg=${e?.message}`
    )
  }

  // 5. Both holds at once: search hold longer than host hold -> host call gets host hold/time, search call gets search hold/time
  const bothHostShort = t + 60_000
  const bothSearchLong = t + 180_000
  b.noteLimit('both-b.test', { until: bothHostShort, scope: 'host' })
  b.noteLimit('both-b.test', { until: bothSearchLong, scope: 'search' })
  const eBothBHost = await runErr('both-b.test', 'host')
  const eBothBSearch = await runErr('both-b.test', 'search')
  assert(
    eBothBHost instanceof budgetMod.HoldError &&
      eBothBHost.scope === 'host' &&
      eBothBHost.until === bothHostShort &&
      eBothBHost.message === `both-b.test asked Git Control to wait. Requests resume at ${fmt(bothHostShort)}.`,
    `both-b (host) mismatch: scope=${eBothBHost?.scope} until=${eBothBHost?.until} msg=${eBothBHost?.message}`
  )
  assert(
    eBothBSearch instanceof budgetMod.HoldError &&
      eBothBSearch.scope === 'search' &&
      eBothBSearch.until === bothSearchLong &&
      eBothBSearch.message === `both-b.test asked Git Control to pause search requests. Search resumes at ${fmt(bothSearchLong)}.`,
    `both-b (search) mismatch: scope=${eBothBSearch?.scope} until=${eBothBSearch?.until} msg=${eBothBSearch?.message}`
  )
})

console.log(`budget: ${fails ? `${fails} failed` : 'all passed'}`)
process.exit(fails ? 1 : 0)
