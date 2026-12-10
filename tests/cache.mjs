import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCache, cacheDir, fingerprint, newSalt, cacheKey, loginPrefix, FORMAT, FILE } from '../worker/cache.mjs'

let fails = 0

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}

async function check(name, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitx-cache-test-'))
  try {
    await fn(dir)
    console.log(`PASS ${name}`)
  } catch (err) {
    fails++
    console.log(`FAIL ${name} :: ${err?.message || err}`)
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
}

// Task 2.1: The store, its fallback and its format rule

await check('round trip', async (dir) => {
  let t = 1_700_000_000_000
  const logs = []
  const c1 = await openCache({ dir, log: (m) => logs.push(m), now: () => t })
  try {
    assert(FORMAT === 1, `expected FORMAT 1, got ${FORMAT}`)
    assert(FILE === 'cache-v1.sqlite', `expected FILE cache-v1.sqlite, got ${FILE}`)
    assert(c1.mode === 'file', `expected file mode, got ${c1.mode}`)
    assert(logs.length === 0, `unexpected log: ${logs.join('; ')}`)
    const ok = c1.set('k1', { items: [1, 2], ok: true }, { at: t })
    assert(ok === true, 'set should return true')
    const r1 = c1.get('k1')
    assert(r1 !== null, 'get should return entry')
    assert(JSON.stringify(r1.value) === JSON.stringify({ items: [1, 2], ok: true }), 'value mismatch')
    assert(r1.at === t, `expected at ${t}, got ${r1.at}`)
    assert(r1.triedAt === t, `expected triedAt ${t}, got ${r1.triedAt}`)
    assert(r1.failed === false, 'expected failed false')
  } finally {
    c1.close()
  }

  const c2 = await openCache({ dir, log: (m) => logs.push(m), now: () => t + 1000 })
  try {
    assert(c2.mode === 'file', `expected file mode on reopen, got ${c2.mode}`)
    const r2 = c2.get('k1')
    assert(r2 !== null, 'reopened get should return entry')
    assert(JSON.stringify(r2.value) === JSON.stringify({ items: [1, 2], ok: true }), 'reopened value mismatch')
    assert(r2.at === t, `expected reopened at ${t}, got ${r2.at}`)
    c2.delete('k1')
    assert(c2.get('k1') === null, 'deleted key should be null')
  } finally {
    c2.close()
  }
})

await check('memory when dir is null', async () => {
  let t = 1_700_000_000_000
  const logs = []
  const c = await openCache({ dir: null, log: (m) => logs.push(m), now: () => t })
  try {
    assert(c.mode === 'memory', `expected memory mode, got ${c.mode}`)
    assert(logs.length === 0, `expected no log when dir is null, got ${logs.length}`)
    c.set('m1', { a: 1 })
    const r = c.get('m1')
    assert(r && r.value.a === 1 && r.at === t, 'memory set/get failed')
  } finally {
    c.close()
  }
})

await check('folder not writable', async (dir) => {
  const blocker = path.join(dir, 'regular-file')
  fs.writeFileSync(blocker, 'not a folder')
  const badDir = path.join(blocker, 'sub')
  const logs = []
  const c = await openCache({ dir: badDir, log: (m) => logs.push(m), now: () => 1000 })
  try {
    assert(c.mode === 'memory', `expected memory mode, got ${c.mode}`)
    assert(logs.length === 1, `expected 1 log call, got ${logs.length}`)
    assert(logs[0].startsWith('cache: memory only ('), `unexpected log format: ${logs[0]}`)
    c.set('k', 'v')
    const r = c.get('k')
    assert(r && r.value === 'v', 'set/get should work in fallback memory mode')
  } finally {
    c.close()
  }
})

await check('damaged file', async (dir) => {
  fs.writeFileSync(path.join(dir, FILE), crypto.randomBytes(4096))
  const logs = []
  const c = await openCache({ dir, log: (m) => logs.push(m), now: () => 2000 })
  try {
    assert(c.mode === 'memory', `expected memory mode on damaged file, got ${c.mode}`)
    assert(logs.length === 1, `expected 1 log call, got ${logs.length}`)
    assert(c.get('anything') === null, 'get should return null for every key')
    c.set('k', { ok: 1 })
    const r = c.get('k')
    assert(r && r.value.ok === 1, 'set/get should work after damaged file')
  } finally {
    c.close()
  }
})

await check('write fails later', async (dir) => {
  const logs = []
  const c = await openCache({ dir, log: (m) => logs.push(m), now: () => 3000 })
  try {
    assert(c.mode === 'file', 'expected file mode initially')
    c.set('before', 1)
    c._breakForTest()
    c.set('after1', 2)
    c.set('after2', 3)
    c.set('after3', 4)
    assert(c.mode === 'memory', `expected mode to become memory, got ${c.mode}`)
    assert(logs.length === 1, `expected log once across multiple failed writes, got ${logs.length}`)
    assert(c.get('before')?.value === 1, 'before key should remain readable')
    assert(c.get('after1')?.value === 2, 'after1 should be readable from memory')
    assert(c.get('after3')?.value === 4, 'after3 should be readable from memory')
  } finally {
    c.close()
  }
})

await check('other format', async (dir) => {
  const filePath = path.join(dir, FILE)
  const raw = new DatabaseSync(filePath)
  raw.exec('CREATE TABLE entries(key TEXT PRIMARY KEY, value TEXT, at INTEGER, tried_at INTEGER, failed INTEGER, read_at INTEGER, bytes INTEGER)')
  raw.exec('PRAGMA user_version = 999')
  raw.prepare('INSERT INTO entries(key, value, at, tried_at, failed, read_at, bytes) VALUES (?, ?, 1, 1, 0, 1, 5)').run('old-key', '"old"')
  raw.close()

  const logs = []
  const c = await openCache({ dir, log: (m) => logs.push(m), now: () => 4000 })
  try {
    assert(c.mode === 'file', `expected file mode after discarding other format, got ${c.mode}`)
    assert(c.get('old-key') === null, 'old format row should be discarded')
    c.set('new-key', 'new')
    assert(c.get('new-key')?.value === 'new', 'new row should store cleanly')
  } finally {
    c.close()
  }

  const verify = new DatabaseSync(filePath)
  try {
    const uv = verify.prepare('PRAGMA user_version').get().user_version
    assert(uv === 1, `expected user_version 1, got ${uv}`)
  } finally {
    verify.close()
  }
})

await check('no sqlite', async (dir) => {
  const logs = []
  const c = await openCache({ dir, log: (m) => logs.push(m), now: () => 5000, sqlite: null })
  try {
    assert(c.mode === 'memory', `expected memory mode when sqlite is null, got ${c.mode}`)
    assert(logs.length === 1, `expected 1 log line, got ${logs.length}`)
    c.set('k', 42)
    assert(c.get('k')?.value === 42, 'memory store should work')
  } finally {
    c.close()
  }
})

await check('two starts in quick succession', async (dir) => {
  const sub = path.join(dir, 'fresh')
  const [c1, c2] = await Promise.all([
    openCache({ dir: sub, log: () => {}, now: () => 6000 }),
    openCache({ dir: sub, log: () => {}, now: () => 6000 })
  ])
  const payload = { id: 7, items: ['alpha', 'beta', 'gamma'] }
  try {
    assert(c1.mode === 'file', `expected c1 in file mode, got ${c1.mode}`)
    assert(c2.mode === 'file', `expected c2 in file mode, got ${c2.mode}`)
    c1.set('race', payload)
    const fromSecond = c2.get('race')
    assert(fromSecond !== null && JSON.stringify(fromSecond.value) === JSON.stringify(payload), 'value stored through first handle must be readable through second')
  } finally {
    c1.close()
    c2.close()
  }

  const c3 = await openCache({ dir: sub, log: () => {}, now: () => 6100 })
  try {
    assert(c3.mode === 'file', `expected c3 in file mode, got ${c3.mode}`)
    const r = c3.get('race')
    assert(r !== null && JSON.stringify(r.value) === JSON.stringify(payload), 'expected whole JSON after reopen')
  } finally {
    c3.close()
  }
})

await check('empty value', async (dir) => {
  const c = await openCache({ dir, log: () => {}, now: () => 7000 })
  try {
    c.set('empty', [])
    const r = c.get('empty')
    assert(r !== null, 'empty array must not return null')
    assert(Array.isArray(r.value) && r.value.length === 0, 'expected []')
  } finally {
    c.close()
  }
  const c2 = await openCache({ dir, log: () => {}, now: () => 7100 })
  try {
    const r = c2.get('empty')
    assert(r !== null && Array.isArray(r.value) && r.value.length === 0, 'empty array must survive reopen')
  } finally {
    c2.close()
  }
})

// Task 2.2: Where the file lives and how it stays small

function diskBytes(dir) {
  let total = 0
  for (const suffix of ['', '-wal']) {
    try {
      total += fs.statSync(path.join(dir, FILE + suffix)).size
    } catch {}
  }
  return total
}

await check('cacheDir', async () => {
  assert(cacheDir({ GITX_CACHE_DIR: '/custom/cache' }, 'darwin', '/home/demo') === '/custom/cache', 'GITX_CACHE_DIR')
  assert(cacheDir({ GITX_CACHE_DIR: '/custom/cache', GITX_CACHE: 'off' }, 'darwin', '/home/demo') === '/custom/cache', 'GITX_CACHE_DIR takes precedence')
  assert(cacheDir({ GITX_CACHE: 'off' }, 'darwin', '/home/demo') === null, 'GITX_CACHE=off')
  assert(cacheDir({}, 'darwin', '/Users/demo') === '/Users/demo/Library/Caches/git-control', 'darwin')
  assert(
    cacheDir({ LOCALAPPDATA: 'C:\\Users\\demo\\Local' }, 'win32', 'C:\\Users\\demo') ===
      'C:\\Users\\demo\\Local\\git-control\\Cache',
    'win32 with LOCALAPPDATA'
  )
  assert(
    cacheDir({}, 'win32', 'C:\\Users\\demo') === 'C:\\Users\\demo\\AppData\\Local\\git-control\\Cache',
    'win32 without LOCALAPPDATA'
  )
  assert(
    cacheDir({ XDG_CACHE_HOME: '/var/cache/demo' }, 'linux', '/home/demo') === '/var/cache/demo/git-control',
    'linux with XDG_CACHE_HOME'
  )
  assert(
    cacheDir({}, 'linux', '/home/demo') === '/home/demo/.cache/git-control',
    'linux without XDG_CACHE_HOME'
  )
})

await check('old repository', async (dir) => {
  const DAY = 24 * 3600_000
  let t = 1_700_000_000_000
  const c0 = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c0.set('stale', { n: 1 })
    c0.set('active', { n: 2 })
  } finally {
    c0.close()
  }

  t += 20 * DAY
  const c20 = await openCache({ dir, log: () => {}, now: () => t })
  try {
    assert(c20.get('active')?.value?.n === 2, 'active readable on day 20')
  } finally {
    c20.close()
  }

  t += 11 * DAY
  const c31 = await openCache({ dir, log: () => {}, now: () => t })
  try {
    assert(c31.get('stale') === null, 'stale entry must be pruned on day 31')
    assert(c31.get('active')?.value?.n === 2, 'entry read on day 20 must remain on day 31')
  } finally {
    c31.close()
  }
})

await check('over the size', async (dir) => {
  const MB = 1024 * 1024
  let t = 1_700_000_000_000
  const makeVal = (i) => ({ i, pad: `${i}:`.repeat(75_000).slice(0, 150_000) })
  const c = await openCache({ dir, log: () => {}, now: () => t, maxBytes: MB })
  try {
    for (let i = 0; i < 20; i++) {
      t += 2 * 60_000
      c.set(`k${i}`, makeVal(i))
      const actual = diskBytes(dir)
      assert(actual <= MB, `after write ${i}, disk bytes ${actual} exceeded ${MB}`)
      assert(c.fileBytes() === actual, `fileBytes() ${c.fileBytes()} != diskBytes ${actual}`)
      c.get('k0')
    }
    assert(c.get('k19')?.value?.i === 19, 'last value stored should be readable')
    assert(c.get('k0')?.value?.i === 0, 'first value (most recently read) should be readable')
    assert(c.get('k1') === null, 'second value (least recently read) should be gone')
  } finally {
    c.close()
  }

  const c2 = await openCache({ dir, log: () => {}, now: () => t + 1000, maxBytes: MB })
  try {
    assert(diskBytes(dir) <= MB, `reopened disk bytes ${diskBytes(dir)} exceeded ${MB}`)
    assert(c2.get('k19')?.value?.i === 19, 'last value should remain readable after reopen')
    assert(c2.get('k0')?.value?.i === 0, 'first value should remain readable after reopen')
    assert(c2.get('k1') === null, 'second value should remain gone after reopen')
  } finally {
    c2.close()
  }
})

await check('too large to keep', async (dir) => {
  const limit = 256 * 1024
  let t = 1_700_000_000_000
  const c = await openCache({ dir, log: () => {}, now: () => t, maxBytes: limit })
  try {
    c.set('small1', { a: 1 })
    c.set('small2', { a: 2 })
    const huge = 'x'.repeat(limit + 10_000)
    c.set('huge', huge)
    assert(c.get('huge')?.value === huge, 'huge value should be readable from memory')
    assert(c.get('small1')?.value?.a === 1, 'small1 should not be removed')
    assert(c.get('small2')?.value?.a === 2, 'small2 should not be removed')
    assert(diskBytes(dir) <= limit, `disk bytes ${diskBytes(dir)} exceeded ${limit}`)
  } finally {
    c.close()
  }

  const c2 = await openCache({ dir, log: () => {}, now: () => t + 1000, maxBytes: limit })
  try {
    assert(c2.get('huge') === null, 'huge value should not be in the file')
    assert(c2.get('small1')?.value?.a === 1, 'small1 should remain on disk')
    assert(c2.get('small2')?.value?.a === 2, 'small2 should remain on disk')
  } finally {
    c2.close()
  }
})

await check('read time', async (dir) => {
  let t = 1_700_000_000_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { v: 1 })
    t += 120_000
    assert(c.get('k')?.value?.v === 1, 'first read')
    const tFirst = t
    c.set('flush1', 1)

    t += 10_000
    assert(c.get('k')?.value?.v === 1, 'second read 10s later')
    c.set('flush2', 2)

    const raw = new DatabaseSync(path.join(dir, FILE))
    try {
      const row = raw.prepare('SELECT read_at FROM entries WHERE key = ?').get('k')
      assert(row.read_at === tFirst, `expected read_at ${tFirst} (no write on 10s read), got ${row.read_at}`)
    } finally {
      raw.close()
    }

    t += 70_000
    const tThird = t
    assert(c.get('k')?.value?.v === 1, 'third read >60s after first')
    t += 10_000
    assert(c.get('k')?.value?.v === 1, 'fourth read 10s after third')
  } finally {
    c.close()
  }

  const raw2 = new DatabaseSync(path.join(dir, FILE))
  try {
    const row = raw2.prepare('SELECT read_at FROM entries WHERE key = ?').get('k')
    assert(row.read_at === t - 10_000, `expected read_at ${t - 10_000}, got ${row.read_at}`)
  } finally {
    raw2.close()
  }
})

await check('reads do not grow the file', async (dir) => {
  const MB = 1024 * 1024
  let t = 1_700_000_000_000
  const c = await openCache({ dir, log: () => {}, now: () => t, maxBytes: MB })
  try {
    for (let i = 0; i < 6; i++) {
      c.set(`r${i}`, { i, pad: `${i}:`.repeat(80_000).slice(0, 155_000) })
    }
    const startBytes = diskBytes(dir)
    assert(startBytes > 900 * 1024 && startBytes <= MB, `expected start just under 1 MB, got ${startBytes}`)

    for (let n = 0; n < 5000; n++) {
      t += 120 // 5000 * 120 ms = 10 simulated minutes
      c.get(`r${n % 6}`)
      if (n % 500 === 499) {
        c._flushReadsForTest()
        const cur = diskBytes(dir)
        assert(cur <= MB, `at read ${n}, disk bytes ${cur} exceeded ${MB}`)
      }
    }
    const endBytes = diskBytes(dir)
    assert(endBytes <= MB, `after 5000 reads, disk bytes ${endBytes} exceeded ${MB}`)
  } finally {
    c.close()
  }
})

// Task 2.3: Login fingerprint and keys bound to machine, host and login

await check('fingerprint is stable and one-way', async () => {
  const secret = 'tok-sample-value-1234'
  const salt1 = newSalt()
  const salt2 = newSalt()
  assert(/^[0-9a-f]{64}$/.test(salt1), `salt should be 64 hex chars, got ${salt1}`)
  assert(salt1 !== salt2, 'two salts should differ')

  const fp1 = fingerprint(secret, salt1)
  const fp2 = fingerprint(secret, salt1)
  assert(fp1 === fp2, 'fingerprint must be deterministic')
  assert(/^[0-9a-f]{64}$/.test(fp1), `fingerprint should be 64 lowercase hex chars, got ${fp1}`)
  assert(fingerprint('other-token', salt1) !== fp1, 'different secret must give different fingerprint')
  assert(fingerprint(secret, salt2) !== fp1, 'different salt must give different fingerprint')
  assert(!fp1.includes(secret), 'fingerprint must not contain secret')
  const sha256 = crypto.createHash('sha256').update(secret).digest('hex')
  const sha1 = crypto.createHash('sha1').update(secret).digest('hex')
  assert(fp1 !== sha256, 'fingerprint must differ from plain SHA-256')
  assert(fp1 !== sha1, 'fingerprint must differ from plain SHA-1')
})

await check('fingerprint refuses empty input', async () => {
  const cases = [
    ['', 'salt'],
    ['secret', ''],
    [null, 'salt'],
    ['secret', null],
    [undefined, 'salt'],
    ['secret', undefined],
    [123, 'salt'],
    ['secret', 123]
  ]
  for (const [s, salt] of cases) {
    let threw = false
    try {
      fingerprint(s, salt)
    } catch (err) {
      threw = err instanceof TypeError
    }
    assert(threw, `expected TypeError for (${String(s)}, ${String(salt)})`)
  }
})

await check('keys differ by every part', async () => {
  const base = { exec: 'local', host: 'forge.example', who: 'cli:alice', kind: 'inbox', id: '/srv/app' }
  const keys = [
    cacheKey(base),
    cacheKey({ ...base, exec: 'remote-a' }),
    cacheKey({ ...base, host: 'other.example' }),
    cacheKey({ ...base, who: 'cli:bob' }),
    cacheKey({ ...base, kind: 'pipelines' }),
    cacheKey({ ...base, id: '/srv/other' })
  ]
  assert(new Set(keys).size === keys.length, 'keys differing in one part must all be distinct')

  const kPair1 = cacheKey({ exec: 'a', host: 'b:c', who: 'u', kind: 'k', id: '' })
  const kPair2 = cacheKey({ exec: 'a:b', host: 'c', who: 'u', kind: 'k', id: '' })
  assert(kPair1 !== kPair2, 'colon boundary collision must not happen')
})

await check('key refuses a missing login', async () => {
  const bad = [
    { exec: 'local', host: 'forge.example', kind: 'inbox' },
    { exec: 'local', host: 'forge.example', who: '', kind: 'inbox' },
    { exec: '', host: 'forge.example', who: 'cli:alice', kind: 'inbox' },
    { exec: 'local', host: '', who: 'cli:alice', kind: 'inbox' },
    { exec: 'local', host: 'forge.example', who: 'cli:alice', kind: '' },
    { exec: 'local', host: 'forge.example', who: 42, kind: 'inbox' }
  ]
  for (const input of bad) {
    let threw = false
    try {
      cacheKey(input)
    } catch (err) {
      threw = err instanceof TypeError
    }
    assert(threw, `expected TypeError for ${JSON.stringify(input)}`)
  }
})

await check('two machines, same path', async (dir) => {
  const c = await openCache({ dir, log: () => {}, now: () => 10_000 })
  try {
    const kA = cacheKey({ exec: 'server-a', host: 'forge.example', who: 'cli:alice', kind: 'pipelines', id: '/srv/app' })
    const kB = cacheKey({ exec: 'server-b', host: 'forge.example', who: 'cli:alice', kind: 'pipelines', id: '/srv/app' })
    assert(kA !== kB, 'keys on two machines must differ')
    c.set(kA, { server: 'A', runs: [1] })
    c.set(kB, { server: 'B', runs: [2] })
    assert(c.get(kA)?.value?.server === 'A', 'server A entry should stay intact')
    assert(c.get(kB)?.value?.server === 'B', 'server B entry should stay intact')
  } finally {
    c.close()
  }
})

await check('login prefix', async (dir) => {
  const c = await openCache({ dir, log: () => {}, now: () => 20_000 })
  try {
    const kA1 = cacheKey({ exec: 'local', host: 'forge.example', who: 'fp-aaa', kind: 'inbox', id: '1' })
    const kA2 = cacheKey({ exec: 'local', host: 'forge.example', who: 'fp-aaa', kind: 'pipelines', id: '/repo' })
    const kB = cacheKey({ exec: 'local', host: 'forge.example', who: 'fp-aaa-longer', kind: 'inbox', id: '1' })
    const kOtherHost = cacheKey({ exec: 'local', host: 'other.example', who: 'fp-aaa', kind: 'inbox', id: '1' })
    const kOtherExec = cacheKey({ exec: 'remote-1', host: 'forge.example', who: 'fp-aaa', kind: 'inbox', id: '1' })

    c.set(kA1, 1)
    c.set(kA2, 2)
    c.set(kB, 3)
    c.set(kOtherHost, 4)
    c.set(kOtherExec, 5)

    const removed = c.deletePrefix(loginPrefix({ exec: 'local', host: 'forge.example', who: 'fp-aaa' }))
    assert(removed === 2, `expected 2 removed, got ${removed}`)
    assert(c.get(kA1) === null && c.get(kA2) === null, 'login A entries must be removed')
    assert(c.get(kB)?.value === 3, 'login B on same host must remain')
    assert(c.get(kOtherHost)?.value === 4, 'login A on other host must remain')
    assert(c.get(kOtherExec)?.value === 5, 'login A on other machine must remain')
  } finally {
    c.close()
  }
})

await check('nothing secret on disk', async (dir) => {
  const token = 's3cr3t-token-value'
  const salt = newSalt()
  const who = fingerprint(token, salt)
  const c = await openCache({ dir, log: () => {}, now: () => 30_000 })
  try {
    const k = cacheKey({ exec: 'local', host: 'forge.example', who, kind: 'inbox', id: 'open' })
    c.set(k, [{ id: 1, title: 'Fix widget' }])
  } finally {
    c.close()
  }

  const needle = Buffer.from(token, 'utf8')
  const files = fs.readdirSync(dir)
  assert(files.length > 0, 'expected cache files on disk')
  for (const name of files) {
    const buf = fs.readFileSync(path.join(dir, name))
    assert(!buf.includes(needle), `found secret text in ${name}`)
  }
})

// Task 2.4: Cached answer first, one refresh at a time

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

await check('cached first', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { items: [1] }, { at: 1000 })
    let calls = 0
    const r = await c.read('k', () => {
      calls++
      return new Promise(() => {})
    }, { maxAge: 1000 })
    assert(r.fromCache === true, 'expected fromCache true')
    assert(r.value.items[0] === 1, 'expected cached value')
    assert(r.at === 1000, `expected at 1000, got ${r.at}`)
    assert(r.failed === false, 'expected failed false')
    assert(r.refresh instanceof Promise, 'expected refresh promise')
    assert(calls === 1, `expected 1 fetch started, got ${calls}`)
    assert(c.inFlight('k') === true, 'expected inFlight true')
  } finally {
    c.close()
  }
})

await check('one refresh', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { v: 1 }, { at: 1000 })
    let calls = 0
    const d = deferred()
    const fn = () => {
      calls++
      return d.promise
    }
    const [r1, r2, r3] = await Promise.all([
      c.read('k', fn, { maxAge: 1000 }),
      c.read('k', fn, { maxAge: 1000 }),
      c.read('k', fn, { maxAge: 1000 })
    ])
    assert(calls === 1, `expected 1 fetch for 3 due reads, got ${calls}`)
    assert(c.inFlight('k') === true, 'expected inFlight true')
    assert(r1.fromCache && r2.fromCache && r3.fromCache, 'all three should return cached')
    d.resolve({ v: 1 })
    await r1.refresh
    assert(c.inFlight('k') === false, 'expected inFlight false after refresh')
  } finally {
    c.close()
  }
})

await check('no signal when unchanged', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { a: 1, b: [2, 3] }, { at: 1000 })
    const changes = []
    const r = await c.read('k', async () => ({ a: 1, b: [2, 3] }), {
      maxAge: 1000,
      onChange: (...args) => changes.push(args)
    })
    await r.refresh
    assert(changes.length === 0, `expected no onChange, got ${changes.length}`)
    assert(c.get('k').at === t, `expected at moved to ${t}, got ${c.get('k').at}`)
  } finally {
    c.close()
  }
})

await check('signal on change', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { items: [1] }, { at: 1000 })
    const changes = []
    const r = await c.read('k', async () => ({ items: [1, 2] }), {
      maxAge: 1000,
      onChange: (key, value, info) => changes.push({ key, value, info })
    })
    await r.refresh
    assert(changes.length === 1, `expected 1 onChange, got ${changes.length}`)
    assert(changes[0].key === 'k', 'wrong key in onChange')
    assert(JSON.stringify(changes[0].value) === JSON.stringify({ items: [1, 2] }), 'wrong value in onChange')
    assert(changes[0].info?.meta === false, 'expected meta: false')
    const r2 = await c.read('k', async () => {
      throw new Error('should not fetch')
    }, { maxAge: 1000 })
    assert(JSON.stringify(r2.value) === JSON.stringify({ items: [1, 2] }), 'next read must return updated value')
    assert(r2.refresh === null, 'not due after refresh')
  } finally {
    c.close()
  }
})

await check('failed refresh keeps the copy', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { ok: 'old' }, { at: 1000 })
    const changes = []
    const r = await c.read('k', async () => {
      throw new Error('network down')
    }, {
      maxAge: 1000,
      onChange: (key, value, info) => changes.push({ key, value, info })
    })
    await r.refresh
    assert(changes.length === 1, `expected 1 onChange, got ${changes.length}`)
    assert(changes[0].info?.meta === true, 'expected meta: true on failure transition')
    assert(changes[0].value.ok === 'old', 'expected stored value in onChange')

    const r2 = await c.read('k', async () => ({ ok: 'should-not-run' }), { maxAge: 1000 })
    assert(r2.value.ok === 'old', 'old value must be kept')
    assert(r2.at === 1000, `expected old at 1000, got ${r2.at}`)
    assert(r2.failed === true, 'expected failed: true')
    assert(r2.refresh === null, 'failed entry must not be due immediately')
  } finally {
    c.close()
  }
})

await check('undefined keeps the copy', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { keep: true }, { at: 1000 })
    const changes = []
    const r = await c.read('k', async () => undefined, {
      maxAge: 1000,
      onChange: (key, value, info) => changes.push({ key, value, info })
    })
    await r.refresh
    const cur = c.get('k')
    assert(cur.value.keep === true, 'undefined must keep stored copy')
    assert(cur.at === 1000, 'at must stay unchanged')
    assert(cur.triedAt === t, `triedAt should be ${t}, got ${cur.triedAt}`)
    assert(cur.failed === true, 'failed should be true')
    assert(changes.length === 1 && changes[0].info?.meta === true, 'expected one meta: true signal')
  } finally {
    c.close()
  }
})

await check('offline', async (dir) => {
  let t = 0
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { v: 'cached' }, { at: 0 })
    let calls = 0
    for (let step = 100; step <= 3000; step += 100) {
      t = step
      const r = await c.read('k', async () => {
        calls++
        throw new Error('offline')
      }, { maxAge: 1000 })
      if (r.refresh) await r.refresh
    }
    assert(calls === 3, `expected exactly 3 fetches over 3000 ms, got ${calls}`)
    assert(c.get('k').value.v === 'cached', 'cached value must stay intact')
    assert(c.get('k').failed === true, 'failed should be true')
  } finally {
    c.close()
  }
})

await check('back online', async (dir) => {
  let t = 0
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { v: 'same' }, { at: 0 })
    t = 2000
    const rFail = await c.read('k', async () => {
      throw new Error('offline')
    }, { maxAge: 1000 })
    await rFail.refresh
    assert(c.get('k').failed === true, 'should be failed before recovery')

    t = 4000
    const changes = []
    const rOk = await c.read('k', async () => ({ v: 'same' }), {
      maxAge: 1000,
      onChange: (key, value, info) => changes.push({ key, value, info })
    })
    await rOk.refresh
    assert(c.get('k').failed === false, 'failed should clear on success')
    assert(c.get('k').at === 4000, 'at should update to 4000')
    assert(changes.length === 1 && changes[0].info?.meta === true, 'expected one meta: true signal on recovery')
  } finally {
    c.close()
  }
})

await check('nothing cached', async (dir) => {
  let t = 5000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    let calls = 0
    const d = deferred()
    const p1 = c.read('miss', () => {
      calls++
      return d.promise
    }, { maxAge: 1000 })
    const p2 = c.read('miss', () => {
      calls++
      return d.promise
    }, { maxAge: 1000 })
    assert(calls === 1, `two concurrent miss reads should share 1 fetch, got ${calls}`)
    d.resolve({ fresh: true })
    const [r1, r2] = await Promise.all([p1, p2])
    assert(r1.fromCache === false && r2.fromCache === false, 'expected fromCache false')
    assert(r1.value.fresh === true && r2.value.fresh === true, 'expected fetched value')
    assert(r1.at === t && r1.failed === false, 'expected at and failed false')

    let rejected = false
    try {
      await c.read('miss-err', async () => {
        throw new Error('boom')
      }, { maxAge: 1000 })
    } catch (err) {
      rejected = err.message === 'boom'
    }
    assert(rejected, 'rejecting fetch on cache miss must reject read')
    assert(c.get('miss-err') === null, 'failed miss must not store anything')
  } finally {
    c.close()
  }
})

await check('force does not join background work', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'old', { at: 1000 })
    const bgD = deferred()
    let bgCalls = 0
    const rBg = await c.read('k', () => {
      bgCalls++
      return bgD.promise
    }, { maxAge: 1000 })
    assert(bgCalls === 1, 'background fetch should start')

    const forceD = deferred()
    let forceCalls = 0
    const forceFn = () => {
      forceCalls++
      return forceD.promise
    }
    const pForce1 = c.read('k', forceFn, { maxAge: 1000, force: true })
    const pForce2 = c.read('k', forceFn, { maxAge: 1000, force: true })
    assert(forceCalls === 1, `two concurrent force reads should share 1 force fetch, got ${forceCalls}`)

    forceD.resolve('forced-value')
    const [rF1, rF2] = await Promise.all([pForce1, pForce2])
    assert(rF1.fromCache === false && rF1.value === 'forced-value', 'force1 should resolve with forced value')
    assert(rF2.fromCache === false && rF2.value === 'forced-value', 'force2 should resolve with forced value')

    bgD.resolve('stale-bg-value')
    await rBg.refresh
    assert(c.get('k').value === 'forced-value', 'late background fetch must not replace forced value')

    // force failure with cached entry resolves with old entry and failed: true
    t = 12_000
    const rFailForce = await c.read('k', async () => {
      throw new Error('transient')
    }, { maxAge: 1000, force: true })
    assert(rFailForce.value === 'forced-value' && rFailForce.failed === true, 'failed force with entry should keep old entry')
  } finally {
    c.close()
  }
})

await check('not due', async (dir) => {
  let t = 1500
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'young', { at: 1000 })
    let calls = 0
    const r = await c.read('k', async () => {
      calls++
      return 'new'
    }, { maxAge: 1000 })
    assert(calls === 0, `not due entry must start no fetch, got ${calls}`)
    assert(r.fromCache === true && r.value === 'young' && r.refresh === null, 'expected cached answer with null refresh')
  } finally {
    c.close()
  }
})

await check('clock set back', async (dir) => {
  let t = 5000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'from-future', { at: 9000 })
    let calls = 0
    const r = await c.read('k', async () => {
      calls++
      return 'refreshed'
    }, { maxAge: 60_000 })
    assert(calls === 1, 'future at must count as due')
    await r.refresh
    assert(c.get('k').value === 'refreshed' && c.get('k').at === 5000, 'should refresh and update at')
  } finally {
    c.close()
  }
})

await check('a newer write wins', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'init', { at: 1000 })
    const d1 = deferred()
    const r1 = await c.read('k', () => d1.promise, { maxAge: 1000 })
    c.set('k', 'B')
    d1.resolve('A')
    await r1.refresh
    assert(c.get('k').value === 'B', `set during refresh must win, got ${c.get('k')?.value}`)

    t = 20_000
    const d2 = deferred()
    const r2 = await c.read('k', () => d2.promise, { maxAge: 1000 })
    c.delete('k')
    d2.resolve('A2')
    await r2.refresh
    assert(c.get('k') === null, 'delete during refresh must keep key absent')

    c.set('pref:1', 'init', { at: 1000 })
    const d3 = deferred()
    const r3 = await c.read('pref:1', () => d3.promise, { maxAge: 1000 })
    c.deletePrefix('pref:')
    d3.resolve('A3')
    await r3.refresh
    assert(c.get('pref:1') === null, 'deletePrefix during refresh must keep key absent')
  } finally {
    c.close()
  }
})

await check('due function', async (dir) => {
  let t = 1500
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('young', 1, { at: 1400 })
    let youngCalls = 0
    const r1 = await c.read('young', async () => {
      youngCalls++
      return 2
    }, { maxAge: 60_000, due: () => true })
    await r1.refresh
    assert(youngCalls === 1, 'due: () => true must refresh a young entry')

    c.set('old', 10, { at: 0 })
    let oldCalls = 0
    const r2 = await c.read('old', async () => {
      oldCalls++
      return 20
    }, { maxAge: 10, due: () => false })
    assert(oldCalls === 0 && r2.refresh === null, 'due: () => false must not refresh an old entry')
  } finally {
    c.close()
  }
})

await check('sign-in error', async (dir) => {
  let t = 0
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { v: 1 }, { at: 0, failed: true })
    t = 2000
    const errors = []
    const authErr = Object.assign(new Error('Unauthorized'), { status: 401 })
    const r = await c.read('k', async () => {
      throw authErr
    }, {
      maxAge: 1000,
      onError: (key, err) => errors.push({ key, err })
    })
    await r.refresh
    assert(errors.length === 1 && errors[0].key === 'k' && errors[0].err.status === 401, 'expected onError called once for 401 even when failed was already true')

    let rejectedStatus = null
    try {
      await c.read('k', async () => {
        throw authErr
      }, {
        maxAge: 1000,
        force: true,
        onError: (key, err) => errors.push({ key, err })
      })
    } catch (err) {
      rejectedStatus = err.status
    }
    assert(rejectedStatus === 401, `expected force read to reject with 401, got ${rejectedStatus}`)
    assert(errors.length === 2, `expected onError called on force 401 too, got ${errors.length}`)

    let rejected403 = null
    const forbErr = Object.assign(new Error('Forbidden'), { status: 403 })
    try {
      await c.read('k', async () => {
        throw forbErr
      }, { maxAge: 1000, force: true })
    } catch (err) {
      rejected403 = err.status
    }
    assert(rejected403 === 403, `expected force read to reject with 403, got ${rejected403}`)
  } finally {
    c.close()
  }
})

await check('shared refresh promise', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'v1', { at: 1000 })
    const d = deferred()
    const r1 = await c.read('k', () => d.promise, { maxAge: 1000 })
    const r2 = await c.read('k', () => d.promise, { maxAge: 1000 })
    assert(r1.refresh !== null, 'first reader should get a refresh promise')
    assert(r1.refresh === r2.refresh, 'second reader must get the exact same refresh promise')
    d.resolve('v2')
    await r2.refresh
    assert(c.get('k').value === 'v2', 'updated value should be stored after shared refresh')
  } finally {
    c.close()
  }
})

// Task 2.5: Clear everything

await check('clear empties', async (dir) => {
  const c = await openCache({ dir, log: () => {}, now: () => 1000 })
  try {
    c.set('k1', { big: 'a'.repeat(200_000) })
    c.set('k2', [1, 2, 3])
    const beforeBytes = diskBytes(dir)
    assert(beforeBytes > 100_000, `expected file > 100 KB before clear, got ${beforeBytes}`)
    const g0 = c.gen
    c.clear()
    assert(c.gen > g0, 'clear must raise cache.gen')
    assert(c.get('k1') === null && c.get('k2') === null, 'every stored key must be null after clear')
    const afterBytes = diskBytes(dir)
    assert(afterBytes < 50_000, `expected VACUUM to shrink file, got ${afterBytes}`)
  } finally {
    c.close()
  }

  const c2 = await openCache({ dir, log: () => {}, now: () => 2000 })
  try {
    assert(c2.get('k1') === null && c2.get('k2') === null, 'cleared keys must remain absent after reopen')
  } finally {
    c2.close()
  }
})

await check('clear during a refresh', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'old', { at: 1000 })
    const d = deferred()
    const changes = []
    const r = await c.read('k', () => d.promise, {
      maxAge: 1000,
      onChange: (...args) => changes.push(args)
    })
    assert(c.inFlight('k') === true, 'expected refresh in flight')
    c.clear()
    assert(c.inFlight('k') === false, 'clear must forget in-flight fetches')
    d.resolve('late-result')
    await r.refresh
    assert(c.get('k') === null, 'late refresh after clear must not write')
    assert(changes.length === 0, `clear must suppress onChange for old refresh, got ${changes.length}`)
  } finally {
    c.close()
  }
})

await check('a forced read after clear does not join old work', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    const dOld = deferred()
    const dNew = deferred()
    let calls = 0
    const pOld = c.read('k', () => {
      calls++
      return dOld.promise
    }, { maxAge: 1000, force: true })
    assert(calls === 1, 'old forced fetch should start')

    c.clear()

    const pNew = c.read('k', () => {
      calls++
      return dNew.promise
    }, { maxAge: 1000, force: true })
    assert(calls === 2, `forced read after clear must start a second fetch, got ${calls}`)

    dOld.resolve('X')
    dNew.resolve('Y')
    await pOld
    const rNew = await pNew
    assert(rNew.value === 'Y', `expected new forced read to return Y, got ${rNew.value}`)
    assert(c.get('k')?.value === 'Y', `expected stored value Y, got ${c.get('k')?.value}`)
  } finally {
    c.close()
  }
})

await check('a stale set is refused', async (dir) => {
  const c = await openCache({ dir, log: () => {}, now: () => 1000 })
  try {
    const g = c.gen
    c.clear()
    const ok = c.set('k', { v: 1 }, { gen: g })
    assert(ok === false, 'stale gen set must return false')
    assert(c.get('k') === null, 'stale gen set must store nothing')
  } finally {
    c.close()
  }
})

await check('usable after clear', async (dir) => {
  let t = 1000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k1', 1)
    c.clear()
    assert(c.set('k2', 2) === true, 'set after clear should succeed')
    assert(c.get('k2')?.value === 2, 'get after clear should return new value')
    const r = await c.read('k3', async () => ({ fresh: 3 }), { maxAge: 1000 })
    assert(r.fromCache === false && r.value.fresh === 3, 'read after clear should fetch and store')
    assert(c.get('k3')?.value?.fresh === 3, 'read value should be cached after clear')
  } finally {
    c.close()
  }
})

await check('clear in memory mode', async () => {
  const c = await openCache({ dir: null, log: () => {}, now: () => 1000 })
  try {
    assert(c.mode === 'memory', 'expected memory mode')
    c.set('m', { a: 1 })
    c.clear()
    assert(c.get('m') === null, 'memory key should be cleared')
    c.set('m2', { a: 2 })
    assert(c.get('m2')?.value?.a === 2, 'memory cache should remain usable after clear')
  } finally {
    c.close()
  }
})

// Fix round 1 checks (H1 to H14)

await check('delete and clear after fallback remove backing file', async (dir) => {
  // Case 1: fallback then deletePrefix and clear
  const sub1 = path.join(dir, 'case1')
  const logs1 = []
  const c1 = await openCache({ dir: sub1, log: (m) => logs1.push(m), now: () => 1000 })
  const kA = cacheKey({ exec: 'local', host: 'forge.example', who: 'fp-a', kind: 'inbox', id: '1' })
  try {
    c1.set(kA, { secret: 'a' })
    c1.set('other', { v: 2 })
    c1._breakForTest()
    c1.get('not-in-mem')
    assert(c1.mode === 'memory', 'expected fallback to memory')
    assert(logs1.length === 1, `expected 1 log, got ${logs1.length}`)
    c1.deletePrefix(loginPrefix({ exec: 'local', host: 'forge.example', who: 'fp-a' }))
    c1.clear()
    assert(logs1.length === 1, `expected no second log, got ${logs1.length}`)
  } finally {
    c1.close()
  }
  const c1b = await openCache({ dir: sub1, log: () => {}, now: () => 2000 })
  try {
    assert(c1b.mode === 'file', 'reopen should be file mode')
    assert(c1b.get(kA) === null, 'kA must not return after reopen')
    assert(c1b.get('other') === null, 'other must not return after reopen')
  } finally {
    c1b.close()
  }

  // Case 2: delete statement fails inside clear()
  const sub2 = path.join(dir, 'case2')
  const logs2 = []
  const c2 = await openCache({ dir: sub2, log: (m) => logs2.push(m), now: () => 1000 })
  try {
    c2.set('k', { v: 1 })
    c2._breakForTest()
    c2.clear()
    assert(c2.mode === 'memory', 'clear failure should switch to memory')
    assert(logs2.length === 1, `expected 1 log, got ${logs2.length}`)
  } finally {
    c2.close()
  }
  const c2b = await openCache({ dir: sub2, log: () => {}, now: () => 2000 })
  try {
    assert(c2b.mode === 'file', 'reopen after failed clear should be file mode')
    assert(c2b.get('k') === null, 'k must not return after failed clear')
  } finally {
    c2b.close()
  }

  // Case 3: fallback then delete()
  const sub3 = path.join(dir, 'case3')
  const logs3 = []
  const c3 = await openCache({ dir: sub3, log: (m) => logs3.push(m), now: () => 1000 })
  try {
    c3.set('k', { v: 1 })
    c3._breakForTest()
    c3.get('not-in-mem')
    c3.delete('k')
    assert(logs3.length === 1, `expected 1 log, got ${logs3.length}`)
  } finally {
    c3.close()
  }
  const c3b = await openCache({ dir: sub3, log: () => {}, now: () => 2000 })
  try {
    assert(c3b.get('k') === null, 'k must not return after delete in fallback mode')
  } finally {
    c3b.close()
  }
})

await check('unserializable refresh keeps copy and settles', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', { ok: 'kept' }, { at: 1000 })
    const r1 = await c.read('k', async () => {
      const circ = {}
      circ.self = circ
      return circ
    }, { maxAge: 1000 })
    let refreshRejected = false
    try {
      await r1.refresh
    } catch {
      refreshRejected = true
    }
    assert(!refreshRejected, 'refresh must never reject on circular object')
    assert(c.inFlight('k') === false, 'inFlight must clear after unserializable refresh')
    assert(c.get('k')?.value?.ok === 'kept' && c.get('k')?.failed === true, 'copy must be kept with failed: true')

    t = 20_000
    const r2 = await c.read('k', async () => ({ n: 1n }), { maxAge: 1000 })
    await r2.refresh
    assert(c.inFlight('k') === false, 'inFlight must clear after BigInt refresh')
    assert(c.get('k')?.value?.ok === 'kept' && c.get('k')?.failed === true, 'BigInt must keep copy with failed: true')

    t = 30_000
    const r3 = await c.read('k', async () => ({ ok: 'recovered' }), { maxAge: 1000 })
    await r3.refresh
    assert(c.get('k')?.value?.ok === 'recovered' && c.get('k')?.failed === false, 'later valid refresh must succeed')
  } finally {
    c.close()
  }
})

await check('clock set back with failing refresh respects interval', async (dir) => {
  let t = 5000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'v', { at: 9_000_000 })
    let calls = 0
    for (let i = 0; i < 30; i++) {
      const r = await c.read('k', async () => {
        calls++
        throw new Error('offline')
      }, { maxAge: 60_000 })
      if (r.refresh) await r.refresh
      t += 100
    }
    assert(calls === 1, `expected 1 fetch over 3 seconds, got ${calls}`)

    t = 5000 + 60_000
    const r2 = await c.read('k', async () => {
      calls++
      return 'ok'
    }, { maxAge: 60_000 })
    assert(r2.refresh !== null, 'expected entry due again after maxAge from triedAt')
    await r2.refresh
    assert(calls === 2, `expected 2nd fetch after maxAge, got ${calls}`)
    assert(c.get('k')?.value === 'ok' && c.get('k')?.failed === false, 'expected recovery')
  } finally {
    c.close()
  }
})

await check('prune stops when checkpoint is busy', async (dir) => {
  const limit = 512 * 1024
  let t = 1_700_000_000_000
  const c = await openCache({ dir, log: () => {}, now: () => t, maxBytes: limit })
  let reader = null
  try {
    for (let i = 0; i < 7; i++) {
      t += 60_000
      c.set(`b${i}`, { i, pad: `${i}:`.repeat(30_000).slice(0, 60_000) })
    }
    reader = new DatabaseSync(path.join(dir, FILE))
    reader.exec('BEGIN; SELECT COUNT(*) FROM entries;')

    const start = Date.now()
    t += 60_000
    c.set('b7', { i: 7, pad: '7:'.repeat(70_000).slice(0, 140_000) })
    const elapsed = Date.now() - start

    let kept = 0
    for (let i = 0; i < 8; i++) {
      if (c.get(`b${i}`) !== null) kept++
    }
    assert(elapsed < 4500, `prune waited more than one busy_timeout (${elapsed} ms)`)
    assert(kept === 8, `expected all 8 entries kept when checkpoint busy, got ${kept}`)

    reader.exec('COMMIT')
    reader.close()
    reader = null

    c.prune()
    assert(diskBytes(dir) <= limit, `after reader closed, prune should shrink file <= ${limit}, got ${diskBytes(dir)}`)
  } finally {
    if (reader) {
      try {
        reader.exec('COMMIT')
      } catch {}
      try {
        reader.close()
      } catch {}
    }
    c.close()
  }
})

await check('value just under maxBytes keeps existing entries and stays memory only', async (dir) => {
  const MB = 1024 * 1024
  let t = 1_700_000_000_000
  const c = await openCache({ dir, log: () => {}, now: () => t, maxBytes: MB })
  try {
    for (let i = 0; i < 5; i++) {
      c.set(`s${i}`, { i })
    }
    const big = 'x'.repeat(MB - 200)
    c.set('big', big)
    assert(c.get('big')?.value === big, 'big value should be readable from memory')
    for (let i = 0; i < 5; i++) {
      assert(c.get(`s${i}`)?.value?.i === i, `small entry s${i} must not be removed`)
    }
    assert(diskBytes(dir) <= MB, `disk bytes ${diskBytes(dir)} exceeded ${MB}`)
  } finally {
    c.close()
  }

  const c2 = await openCache({ dir, log: () => {}, now: () => t + 1000, maxBytes: MB })
  try {
    assert(c2.get('big') === null, 'big value should not be in the file')
    for (let i = 0; i < 5; i++) {
      assert(c2.get(`s${i}`)?.value?.i === i, `small entry s${i} must remain on disk after reopen`)
    }
    assert(diskBytes(dir) <= MB, `reopened disk bytes ${diskBytes(dir)} exceeded ${MB}`)
  } finally {
    c2.close()
  }
})

await check('late error from superseded fetch does not fire onError', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'old', { at: 1000 })
    const bgD = deferred()
    const errors = []
    const rBg = await c.read('k', () => bgD.promise, {
      maxAge: 1000,
      onError: (key, err) => {
        errors.push({ key, status: err.status })
        c.delete(key)
      }
    })

    const rForce = await c.read('k', async () => 'fresh', { maxAge: 1000, force: true })
    assert(rForce.value === 'fresh', 'forced read should store fresh value')

    bgD.reject(Object.assign(new Error('Forbidden'), { status: 403 }))
    await rBg.refresh

    assert(errors.length === 0, `superseded fetch must not call onError, got ${errors.length}`)
    assert(c.get('k')?.value === 'fresh', `newer value must remain, got ${c.get('k')?.value}`)
  } finally {
    c.close()
  }
})

await check('caller mutations do not corrupt stored values', async (dir) => {
  let t = 5000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    const input = { items: [{ id: 1 }] }
    c.set('k', input, { at: 1000 })
    input.items[0].extra = 'mutated-input'
    assert(c.get('k')?.value?.items[0]?.extra === undefined, 'mutating input to set must not affect stored value')

    const g1 = c.get('k')
    g1.value.items[0].extra = 'mutated-get'
    assert(c.get('k')?.value?.items[0]?.extra === undefined, 'mutating get result must not affect stored value')

    const r1 = await c.read('k', async () => ({ items: [{ id: 1 }] }), { maxAge: 1000 })
    r1.value.items[0].extra = 'mutated-read'
    await r1.refresh
    assert(c.get('k')?.value?.items[0]?.extra === undefined, 'mutating read result must not affect stored value')

    const r2 = await c.read('miss', async () => ({ items: [{ id: 2 }] }), { maxAge: 1000 })
    r2.value.items[0].extra = 'mutated-miss'
    assert(c.get('miss')?.value?.items[0]?.extra === undefined, 'mutating miss read result must not affect stored value')
  } finally {
    c.close()
  }
})

await check('damaged row logs fixed message without content and is dropped', async (dir) => {
  const c0 = await openCache({ dir, log: () => {}, now: () => 1000 })
  try {
    c0.set('good', { ok: true })
  } finally {
    c0.close()
  }

  const raw = new DatabaseSync(path.join(dir, FILE))
  try {
    raw
      .prepare('INSERT INTO entries(key, value, at, tried_at, failed, read_at, bytes) VALUES (?, ?, 1000, 1000, 0, 1000, 30)')
      .run('bad', 'private-title-xyz{not-json')
  } finally {
    raw.close()
  }

  const logs = []
  const c1 = await openCache({ dir, log: (m) => logs.push(m), now: () => 2000 })
  try {
    assert(c1.get('bad') === null, 'damaged row must return null')
    assert(c1.mode === 'file', `damaged row must keep file mode, got ${c1.mode}`)
    assert(logs.length === 1, `expected 1 log, got ${logs.length}`)
    assert(logs[0] === 'cache: damaged entry dropped', `expected fixed log message, got ${logs[0]}`)
    assert(!logs[0].includes('private-title-xyz'), 'log must not contain row text')
    assert(c1.get('good')?.value?.ok === true, 'healthy rows must stay readable')
  } finally {
    c1.close()
  }

  const logs2 = []
  const c2 = await openCache({ dir, log: (m) => logs2.push(m), now: () => 3000 })
  try {
    assert(c2.get('bad') === null, 'dropped row must stay absent on reopen')
    assert(logs2.length === 0, `expected 0 logs after row was dropped, got ${logs2.length}`)
  } finally {
    c2.close()
  }
})

await check('clear inside onChange stops remaining callbacks', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'old', { at: 1000 })
    const d = deferred()
    const called = []
    const r1 = await c.read('k', () => d.promise, {
      maxAge: 1000,
      onChange: () => {
        called.push(1)
        c.clear()
      }
    })
    await c.read('k', () => d.promise, {
      maxAge: 1000,
      onChange: () => {
        called.push(2)
      }
    })
    d.resolve('new')
    await r1.refresh
    assert(called.length === 1 && called[0] === 1, `expected only first callback to run, got [${called.join(',')}]`)
    assert(c.get('k') === null, 'cache should remain cleared')
  } finally {
    c.close()
  }
})

await check('open checks table and version in one transaction', async (dir) => {
  let tableInTx = false
  let versionInTx = false
  let injectedBetween = false

  class InspectDb {
    constructor(filePath) {
      this.filePath = filePath
      this.inner = new DatabaseSync(filePath)
    }
    exec(sql) {
      return this.inner.exec(sql)
    }
    prepare(sql) {
      const stmt = this.inner.prepare(sql)
      if (/sqlite_master/i.test(sql)) {
        return {
          get: (...args) => {
            tableInTx = this.inner.isTransaction
            const res = stmt.get(...args)
            if (!res && !this.inner.isTransaction && !injectedBetween) {
              injectedBetween = true
              const peer = new DatabaseSync(this.filePath)
              try {
                peer.exec(
                  'CREATE TABLE entries(key TEXT PRIMARY KEY, value TEXT, at INTEGER, tried_at INTEGER, failed INTEGER, read_at INTEGER, bytes INTEGER); PRAGMA user_version = 1;'
                )
                peer
                  .prepare('INSERT INTO entries VALUES (?, ?, 1000, 1000, 0, 1000, 10)')
                  .run('from-peer', '"kept"')
              } finally {
                peer.close()
              }
            }
            return res
          }
        }
      }
      if (/PRAGMA\s+user_version/i.test(sql)) {
        return {
          get: (...args) => {
            versionInTx = this.inner.isTransaction
            return stmt.get(...args)
          }
        }
      }
      return stmt
    }
    close() {
      return this.inner.close()
    }
  }

  const c = await openCache({ dir, log: () => {}, now: () => 2000, sqlite: { DatabaseSync: InspectDb } })
  try {
    assert(c.mode === 'file', `expected file mode, got ${c.mode}`)
    assert(tableInTx, 'table existence check must run inside a transaction')
    assert(versionInTx, 'user_version check must run inside a transaction')
    assert(!injectedBetween, 'peer must not be able to initialize between table and version checks')
  } finally {
    c.close()
  }
})

await check('second open after damaged file uses file mode', async (dir) => {
  fs.writeFileSync(path.join(dir, FILE), crypto.randomBytes(4096))
  const logs1 = []
  const c1 = await openCache({ dir, log: (m) => logs1.push(m), now: () => 1000 })
  try {
    assert(c1.mode === 'memory', `first open expected memory mode, got ${c1.mode}`)
    assert(logs1.length === 1, `first open expected 1 log, got ${logs1.length}`)
  } finally {
    c1.close()
  }

  const logs2 = []
  const c2 = await openCache({ dir, log: (m) => logs2.push(m), now: () => 2000 })
  try {
    assert(c2.mode === 'file', `second open expected file mode, got ${c2.mode}`)
    assert(logs2.length === 0, `second open expected 0 logs, got ${logs2.length}`)
    c2.set('recovered', { ok: true })
  } finally {
    c2.close()
  }

  const c3 = await openCache({ dir, log: () => {}, now: () => 3000 })
  try {
    assert(c3.mode === 'file' && c3.get('recovered')?.value?.ok === true, 'recovered file must persist')
  } finally {
    c3.close()
  }
})

await check('failed force read returns latest stored entry', async (dir) => {
  let t = 5000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'old', { at: 1000 })
    const d = deferred()
    const pForce = c.read('k', () => d.promise, { maxAge: 1000, force: true })
    t = 6000
    c.set('k', 'newer', { at: 6000 })
    d.reject(new Error('transient'))
    const r = await pForce
    assert(r.value === 'newer', `expected latest entry 'newer', got ${r.value}`)
    assert(r.at === 6000, `expected at 6000, got ${r.at}`)
    assert(r.failed === false, `expected failed false for newer write, got ${r.failed}`)
    assert(r.fromCache === true, 'expected fromCache true')
  } finally {
    c.close()
  }
})

await check('refresh ending after close writes nothing and logs nothing', async (dir) => {
  let t = 10_000
  const logs = []
  const changes = []
  const c = await openCache({ dir, log: (m) => logs.push(m), now: () => t })
  const d = deferred()
  c.set('k', 'old', { at: 1000 })
  const r = await c.read('k', () => d.promise, {
    maxAge: 1000,
    onChange: (...args) => changes.push(args)
  })
  c.close()

  d.resolve('after-close')
  await r.refresh

  assert(logs.length === 0, `expected 0 logs after close, got ${logs.join('; ')}`)
  assert(c.mode === 'file', `close + late refresh must not flip mode, got ${c.mode}`)
  assert(changes.length === 0, `expected 0 onChange calls after close, got ${changes.length}`)

  const c2 = await openCache({ dir, log: () => {}, now: () => 20_000 })
  try {
    assert(c2.get('k')?.value === 'old', `late refresh after close must not write to file, got ${c2.get('k')?.value}`)
  } finally {
    c2.close()
  }
})

await check('forced read replacing background refresh notifies background onChange', async (dir) => {
  let t = 10_000
  const c = await openCache({ dir, log: () => {}, now: () => t })
  try {
    c.set('k', 'old', { at: 1000 })
    const bgD = deferred()
    const bgChanges = []
    const rBg = await c.read('k', () => bgD.promise, {
      maxAge: 1000,
      onChange: (key, value, info) => bgChanges.push({ key, value, info })
    })

    const rForce = await c.read('k', async () => 'new', { maxAge: 1000, force: true })
    assert(rForce.value === 'new', 'forced read should return new value')
    assert(bgChanges.length === 1, `expected background onChange called once, got ${bgChanges.length}`)
    assert(bgChanges[0].value === 'new' && bgChanges[0].info?.meta === false, 'expected new value with meta: false')

    bgD.resolve('stale-bg')
    await rBg.refresh
    assert(bgChanges.length === 1, `late background resolve must not call onChange again, got ${bgChanges.length}`)
    assert(c.get('k')?.value === 'new', 'stored value must remain new')
  } finally {
    c.close()
  }
})

console.log(`cache: ${fails ? `${fails} failed` : 'all passed'}`)
process.exit(fails ? 1 : 0)
