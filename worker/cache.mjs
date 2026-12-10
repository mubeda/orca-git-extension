import { createHmac, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const FORMAT = 1
export const FILE = 'cache-v1.sqlite'

const READ_AT_STEP_MS = 60_000
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024
const DEFAULT_MAX_IDLE_MS = 30 * 24 * 3600_000

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS entries(
  key TEXT PRIMARY KEY,
  value TEXT,
  at INTEGER,
  tried_at INTEGER,
  failed INTEGER,
  read_at INTEGER,
  bytes INTEGER
)`

export function cacheDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env?.GITX_CACHE_DIR) return env.GITX_CACHE_DIR
  if (env?.GITX_CACHE === 'off') return null
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Caches', 'git-control')
  if (platform === 'win32') {
    const base = env?.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
    return path.win32.join(base, 'git-control', 'Cache')
  }
  const base = env?.XDG_CACHE_HOME || path.posix.join(home, '.cache')
  return path.posix.join(base, 'git-control')
}

export function fingerprint(secret, salt) {
  if (typeof secret !== 'string' || !secret || typeof salt !== 'string' || !salt) {
    throw new TypeError('fingerprint requires non-empty strings')
  }
  return createHmac('sha256', salt).update(secret).digest('hex')
}

export function newSalt() {
  return randomBytes(32).toString('hex')
}

function requirePart(val, name) {
  if (typeof val !== 'string' || !val) {
    throw new TypeError(`cache key requires non-empty ${name}`)
  }
}

export function cacheKey({ exec, host, who, kind, id = '' } = {}) {
  requirePart(exec, 'exec')
  requirePart(host, 'host')
  requirePart(who, 'who')
  requirePart(kind, 'kind')
  if (typeof id !== 'string') {
    throw new TypeError('cache key id must be a string')
  }
  return JSON.stringify([exec, host, who, kind, id])
}

export function loginPrefix({ exec, host, who } = {}) {
  requirePart(exec, 'exec')
  requirePart(host, 'host')
  requirePart(who, 'who')
  return JSON.stringify([exec, host, who]).slice(0, -1) + ','
}

async function loadSqlite(override) {
  if (override !== undefined) return override
  try {
    return await import('node:sqlite')
  } catch {
    return null
  }
}

function unlinkCompanions(filePath) {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(filePath + suffix)
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e
    }
  }
}

function isDamagedDbError(err) {
  return err?.errcode === 26 || err?.errcode === 11 || /not a database|malformed/i.test(String(err?.message || ''))
}

function openDb(DatabaseSync, filePath, allowReset) {
  const db = new DatabaseSync(filePath)
  try {
    db.exec('PRAGMA busy_timeout=2000')
    db.exec('PRAGMA auto_vacuum=INCREMENTAL')
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('PRAGMA synchronous=NORMAL')

    let mismatch = false
    db.exec('BEGIN IMMEDIATE')
    try {
      const hasEntries = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='entries'").get()
      const version = db.prepare('PRAGMA user_version').get()?.user_version ?? 0

      if (!hasEntries && version === 0) {
        db.exec(`${CREATE_TABLE}; PRAGMA user_version = ${FORMAT};`)
      } else if (version !== FORMAT || !hasEntries) {
        mismatch = true
      }
      db.exec('COMMIT')
    } catch (inner) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw inner
    }

    if (mismatch) {
      if (!allowReset) throw new Error('cache format mismatch')
      db.close()
      unlinkCompanions(filePath)
      return openDb(DatabaseSync, filePath, false)
    }
    return db
  } catch (err) {
    try {
      db.close()
    } catch {}
    throw err
  }
}

export async function openCache({
  dir = null,
  log = () => {},
  now = () => Date.now(),
  maxBytes = DEFAULT_MAX_BYTES,
  maxIdleMs = DEFAULT_MAX_IDLE_MS,
  sqlite
} = {}) {
  let mode = 'memory'
  let gen = 0
  let db = null
  let stmts = null
  let filePath = dir != null ? path.join(dir, FILE) : null
  let loggedFallback = false
  let fellBack = false
  let fileRemoved = false
  let closed = false
  let flushTimer = null
  const mem = new Map()
  const dirtyReads = new Map()
  const bgJobs = new Map()
  const forcedJobs = new Map()
  const keyWriteSeq = new Map()
  const latestFetchSeq = new Map()
  let fetchSeq = 0

  const bumpWrite = (key) => {
    if (bgJobs.has(key) || forcedJobs.has(key)) {
      keyWriteSeq.set(key, (keyWriteSeq.get(key) || 0) + 1)
    }
  }

  const removeBackingFile = () => {
    if (!filePath || fileRemoved) return
    fileRemoved = true
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(filePath + suffix)
      } catch {}
    }
  }

  const fallback = (err) => {
    if (closed) return
    mode = 'memory'
    fellBack = true
    if (flushTimer) {
      clearInterval(flushTimer)
      flushTimer = null
    }
    dirtyReads.clear()
    if (db) {
      try {
        db.close()
      } catch {}
      db = null
    }
    stmts = null
    if (isDamagedDbError(err)) removeBackingFile()
    if (!loggedFallback) {
      loggedFallback = true
      try {
        log(`cache: memory only (${err?.message || err})`)
      } catch {}
    }
  }

  const fileBytes = () => {
    if (mode !== 'file' || !filePath) return 0
    let total = 0
    for (const suffix of ['', '-wal']) {
      try {
        total += fs.statSync(filePath + suffix).size
      } catch {}
    }
    return total
  }

  const vacuumAndCheckpoint = () => {
    db.exec('PRAGMA incremental_vacuum')
    const cp = stmts.checkpoint.get()
    return (cp?.busy ?? 0) !== 0
  }

  const flushReads = (checkSize = true) => {
    if (closed || mode !== 'file' || dirtyReads.size === 0) return
    try {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const [k, readAt] of dirtyReads) {
          stmts.touch.run(readAt, k)
        }
        db.exec('COMMIT')
      } catch (inner) {
        try {
          db.exec('ROLLBACK')
        } catch {}
        throw inner
      }
      dirtyReads.clear()
      if (checkSize && fileBytes() > maxBytes) {
        pruneInternal(null)
      }
    } catch (err) {
      fallback(err)
    }
  }

  const pruneInternal = (keepKey = null) => {
    if (closed) return { removed: 0 }
    let removed = 0
    const cutoff = now() - maxIdleMs
    if (mode !== 'file') {
      for (const [k, entry] of mem) {
        if (k !== keepKey && entry.readAt < cutoff) {
          mem.delete(k)
          removed++
        }
      }
      return { removed }
    }

    flushReads(false)
    if (mode !== 'file') return { removed }

    try {
      const idleRows = stmts.idleKeys.all(cutoff)
      let idleRemoved = 0
      for (const row of idleRows) {
        if (row.key === keepKey) continue
        stmts.del.run(row.key)
        mem.delete(row.key)
        dirtyReads.delete(row.key)
        removed++
        idleRemoved++
      }
      let busy = false
      if (idleRemoved > 0 || fileBytes() > maxBytes) {
        busy = vacuumAndCheckpoint()
      }

      while (!busy && fileBytes() > maxBytes) {
        const before = fileBytes()
        const need = Math.max(before - maxBytes, 4096)
        const rows = keepKey === null ? stmts.oldestAny.all() : stmts.oldestExcept.all(keepKey)
        if (!rows.length) {
          if (keepKey !== null) {
            stmts.del.run(keepKey)
            const kept = mem.get(keepKey)
            if (kept) kept.onDisk = false
            dirtyReads.delete(keepKey)
            vacuumAndCheckpoint()
          }
          break
        }
        let freed = 0
        const victims = []
        for (const row of rows) {
          victims.push(row.key)
          freed += Number(row.bytes || 0)
          if (freed >= need) break
        }
        for (const k of victims) {
          stmts.del.run(k)
          mem.delete(k)
          dirtyReads.delete(k)
          removed++
        }
        busy = vacuumAndCheckpoint()
        if (busy || fileBytes() >= before) break
      }
    } catch (err) {
      fallback(err)
    }
    return { removed }
  }

  if (dir != null) {
    const mod = await loadSqlite(sqlite)
    if (!mod?.DatabaseSync) {
      fallback(new Error('node:sqlite unavailable'))
    } else {
      try {
        fs.mkdirSync(dir, { recursive: true })
        db = openDb(mod.DatabaseSync, filePath, true)
        stmts = {
          get: db.prepare('SELECT value, at, tried_at, failed, read_at, bytes FROM entries WHERE key = ?'),
          set: db.prepare(
            'INSERT OR REPLACE INTO entries(key, value, at, tried_at, failed, read_at, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ),
          del: db.prepare('DELETE FROM entries WHERE key = ?'),
          delPrefix: db.prepare('DELETE FROM entries WHERE substr(key, 1, length(?)) = ?'),
          touch: db.prepare('UPDATE entries SET read_at = ? WHERE key = ?'),
          updateMeta: db.prepare('UPDATE entries SET at = ?, tried_at = ?, failed = ? WHERE key = ?'),
          idleKeys: db.prepare('SELECT key FROM entries WHERE read_at < ?'),
          oldestAny: db.prepare('SELECT key, bytes FROM entries ORDER BY read_at ASC, rowid ASC'),
          oldestExcept: db.prepare('SELECT key, bytes FROM entries WHERE key != ? ORDER BY read_at ASC, rowid ASC'),
          checkpoint: db.prepare('PRAGMA wal_checkpoint(TRUNCATE)')
        }
        mode = 'file'
        flushTimer = setInterval(() => flushReads(true), READ_AT_STEP_MS)
        flushTimer.unref?.()
        pruneInternal(null)
      } catch (err) {
        fallback(err)
      }
    }
  }

  const recordRead = (key, entry) => {
    const t = now()
    if (t - entry.readAt >= READ_AT_STEP_MS) {
      entry.readAt = t
      if (mode === 'file' && entry.onDisk) {
        dirtyReads.set(key, t)
      }
    }
  }

  const getEntry = (key) => {
    const hit = mem.get(key)
    if (hit) return hit
    if (closed || mode !== 'file') return null
    let row
    try {
      row = stmts.get.get(key)
    } catch (err) {
      fallback(err)
      return null
    }
    if (!row) return null
    try {
      if (typeof row.value !== 'string') throw new Error('invalid')
      JSON.parse(row.value)
    } catch {
      try {
        log('cache: damaged entry dropped')
      } catch {}
      try {
        stmts.del.run(key)
      } catch (err) {
        fallback(err)
        removeBackingFile()
      }
      return null
    }
    const entry = {
      json: row.value,
      at: row.at,
      triedAt: row.tried_at,
      failed: Boolean(row.failed),
      readAt: row.read_at,
      bytes: row.bytes,
      onDisk: true
    }
    mem.set(key, entry)
    return entry
  }

  const get = (key) => {
    const entry = getEntry(key)
    if (!entry) return null
    recordRead(key, entry)
    return { value: JSON.parse(entry.json), at: entry.at, triedAt: entry.triedAt, failed: entry.failed }
  }

  // shortcut: headroom assumes 4 KiB SQLite pages and one small table, upgrade to reading PRAGMA page_size if custom page sizes or extra indexes are added
  const fitsInFile = (bytes) => bytes + 20_480 + Math.ceil(bytes / 4092) * 8 <= maxBytes

  const writeEntry = (key, json, { at, triedAt, failed, readAt }) => {
    if (closed) return
    const bytes = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(json, 'utf8')
    const entry = { json, at, triedAt, failed: Boolean(failed), readAt, bytes, onDisk: false }
    mem.set(key, entry)
    dirtyReads.delete(key)

    if (mode === 'file') {
      if (!fitsInFile(bytes)) {
        try {
          stmts.del.run(key)
        } catch (err) {
          fallback(err)
        }
        return
      }
      flushReads(false)
      if (mode === 'file') {
        try {
          stmts.set.run(key, json, at, triedAt, failed ? 1 : 0, readAt, bytes)
          entry.onDisk = true
          if (fileBytes() > maxBytes) {
            pruneInternal(key)
          }
        } catch (err) {
          fallback(err)
        }
      }
    }
  }

  const updateMeta = (key, entry, { at, triedAt, failed }) => {
    if (closed) return
    entry.at = at
    entry.triedAt = triedAt
    entry.failed = Boolean(failed)
    if (mode === 'file' && entry.onDisk) {
      try {
        stmts.updateMeta.run(at, triedAt, failed ? 1 : 0, key)
        if (fileBytes() > maxBytes) {
          pruneInternal(key)
        }
      } catch (err) {
        fallback(err)
      }
    }
  }

  const set = (key, value, { at = now(), failed = false, gen: expectedGen } = {}) => {
    if (closed) return false
    if (expectedGen !== undefined && expectedGen !== gen) return false
    const json = JSON.stringify(value)
    if (json === undefined) return false
    bumpWrite(key)
    writeEntry(key, json, { at, triedAt: at, failed, readAt: now() })
    return true
  }

  const del = (key) => {
    if (closed) return
    bumpWrite(key)
    mem.delete(key)
    dirtyReads.delete(key)
    if (mode === 'file') {
      try {
        stmts.del.run(key)
      } catch (err) {
        fallback(err)
        removeBackingFile()
      }
    } else if (fellBack) {
      removeBackingFile()
    }
  }

  const deletePrefix = (prefix) => {
    if (closed) return 0
    for (const k of bgJobs.keys()) {
      if (k.startsWith(prefix)) bumpWrite(k)
    }
    for (const k of forcedJobs.keys()) {
      if (k.startsWith(prefix)) bumpWrite(k)
    }
    let memOnly = 0
    let memTotal = 0
    for (const [k, entry] of mem) {
      if (k.startsWith(prefix)) {
        mem.delete(k)
        dirtyReads.delete(k)
        memTotal++
        if (!entry.onDisk) memOnly++
      }
    }
    if (mode === 'file') {
      try {
        const res = stmts.delPrefix.run(prefix, prefix)
        return Number(res.changes || 0) + memOnly
      } catch (err) {
        fallback(err)
        removeBackingFile()
      }
    } else if (fellBack) {
      removeBackingFile()
    }
    return memTotal
  }

  const emitChanges = (job, key, json, info) => {
    for (const fn of job.onChanges) {
      if (closed || job.startGen !== gen) break
      try {
        fn(key, JSON.parse(json), info)
      } catch {}
    }
  }

  const startJob = (key, fetchFn, { isForced, onChange, onError }) => {
    const map = isForced ? forcedJobs : bgJobs
    const job = {
      seq: ++fetchSeq,
      startGen: gen,
      startWriteSeq: keyWriteSeq.get(key) || 0,
      onChanges: new Set(),
      onErrors: new Set(),
      result: null,
      done: null
    }
    if (isForced) {
      const replaced = bgJobs.get(key)
      if (replaced) {
        for (const fn of replaced.onChanges) job.onChanges.add(fn)
        for (const fn of replaced.onErrors) job.onErrors.add(fn)
        replaced.onChanges.clear()
        replaced.onErrors.clear()
      }
    }
    if (typeof onChange === 'function') job.onChanges.add(onChange)
    if (typeof onError === 'function') job.onErrors.add(onError)
    latestFetchSeq.set(key, job.seq)
    map.set(key, job)

    job.result = (async () => {
      let val
      let err = null
      let rejected = false
      let isUndefined = false
      let json
      let t = 0
      try {
        try {
          val = await fetchFn()
        } catch (e) {
          rejected = true
          err = e
        }
        if (!rejected) {
          if (val === undefined) {
            isUndefined = true
          } else {
            try {
              json = JSON.stringify(val)
              if (json === undefined) isUndefined = true
            } catch (e) {
              rejected = true
              err = e
            }
          }
        }

        t = now()
        const isCurrent = () =>
          !closed &&
          job.startGen === gen &&
          (keyWriteSeq.get(key) || 0) === job.startWriteSeq &&
          latestFetchSeq.get(key) === job.seq
        if (isCurrent()) {
          if (rejected && err && (err.status === 401 || err.status === 403)) {
            for (const fn of job.onErrors) {
              if (closed || job.startGen !== gen) break
              try {
                fn(key, err)
              } catch {}
            }
          }
          if (isCurrent()) {
            const prev = getEntry(key)
            if (!rejected && !isUndefined) {
              if (prev && prev.json === json) {
                const wasFailed = prev.failed
                updateMeta(key, prev, { at: t, triedAt: t, failed: false })
                if (wasFailed) {
                  emitChanges(job, key, json, { meta: true })
                }
              } else {
                writeEntry(key, json, { at: t, triedAt: t, failed: false, readAt: t })
                emitChanges(job, key, json, { meta: false })
              }
            } else if (prev) {
              const wasFailed = prev.failed
              updateMeta(key, prev, { at: prev.at, triedAt: t, failed: true })
              if (!wasFailed) {
                emitChanges(job, key, prev.json, { meta: true })
              }
            }
          }
        }
      } finally {
        if (map.get(key) === job) map.delete(key)
        if (!bgJobs.has(key) && !forcedJobs.has(key)) {
          latestFetchSeq.delete(key)
          keyWriteSeq.delete(key)
        }
      }

      if (!rejected && !isUndefined) return { ok: true, json, at: t }
      return { ok: false, rejected, error: err, isUndefined }
    })()

    job.done = job.result.then(() => undefined)
    return job
  }

  const isDueEntry = (entry, maxAge, due) => {
    if (typeof due === 'function') return Boolean(due(entry))
    const t = now()
    if (entry.triedAt > t) return true
    if (entry.at > t) return t - entry.triedAt >= maxAge
    return t - Math.max(entry.at, entry.triedAt) >= maxAge
  }

  const attachCallbacks = (job, onChange, onError) => {
    if (typeof onChange === 'function') job.onChanges.add(onChange)
    if (typeof onError === 'function') job.onErrors.add(onError)
  }

  const read = async (key, fetchFn, { maxAge, due, force = false, onChange, onError } = {}) => {
    const entry = get(key)

    if (entry !== null && !force) {
      const existing = forcedJobs.get(key) || bgJobs.get(key)
      if (existing) {
        attachCallbacks(existing, onChange, onError)
        return { value: entry.value, at: entry.at, failed: entry.failed, fromCache: true, refresh: existing.done }
      }
      if (isDueEntry(entry, maxAge, due)) {
        const job = startJob(key, fetchFn, { isForced: false, onChange, onError })
        return { value: entry.value, at: entry.at, failed: entry.failed, fromCache: true, refresh: job.done }
      }
      return { value: entry.value, at: entry.at, failed: entry.failed, fromCache: true, refresh: null }
    }

    if (force) {
      let job = forcedJobs.get(key)
      if (job) {
        attachCallbacks(job, onChange, onError)
      } else {
        job = startJob(key, fetchFn, { isForced: true, onChange, onError })
      }
      const outcome = await job.result
      if (outcome.ok) {
        return { value: JSON.parse(outcome.json), at: outcome.at, failed: false, fromCache: false, refresh: null }
      }
      if (outcome.rejected && outcome.error && (outcome.error.status === 401 || outcome.error.status === 403)) {
        throw outcome.error
      }
      const latest = get(key)
      if (latest !== null) {
        return { value: latest.value, at: latest.at, failed: latest.failed, fromCache: true, refresh: null }
      }
      if (outcome.rejected) throw outcome.error
      return { value: undefined, at: 0, failed: true, fromCache: false, refresh: null }
    }

    let job = forcedJobs.get(key) || bgJobs.get(key)
    if (job) {
      attachCallbacks(job, onChange, onError)
    } else {
      job = startJob(key, fetchFn, { isForced: false, onChange, onError })
    }
    const outcome = await job.result
    if (outcome.ok) {
      return { value: JSON.parse(outcome.json), at: outcome.at, failed: false, fromCache: false, refresh: null }
    }
    if (outcome.rejected) throw outcome.error
    return { value: undefined, at: 0, failed: true, fromCache: false, refresh: null }
  }

  const inFlight = (key) => bgJobs.has(key) || forcedJobs.has(key)

  const clear = () => {
    if (closed) return
    gen++
    mem.clear()
    dirtyReads.clear()
    bgJobs.clear()
    forcedJobs.clear()
    keyWriteSeq.clear()
    latestFetchSeq.clear()
    if (mode === 'file') {
      try {
        db.exec('DELETE FROM entries')
        db.exec('VACUUM')
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch (err) {
        fallback(err)
        removeBackingFile()
      }
    } else if (fellBack) {
      removeBackingFile()
    }
  }

  const close = () => {
    if (closed) return
    if (flushTimer) {
      clearInterval(flushTimer)
      flushTimer = null
    }
    flushReads(true)
    closed = true
    bgJobs.clear()
    forcedJobs.clear()
    keyWriteSeq.clear()
    latestFetchSeq.clear()
    if (db) {
      try {
        db.close()
      } catch {}
      db = null
    }
    stmts = null
  }

  const _breakForTest = () => {
    if (db) {
      try {
        db.close()
      } catch {}
    }
  }

  return {
    get mode() {
      return mode
    },
    get gen() {
      return gen
    },
    get,
    set,
    delete: del,
    deletePrefix,
    read,
    inFlight,
    clear,
    prune: () => pruneInternal(null),
    fileBytes,
    close,
    _breakForTest,
    _flushReadsForTest: () => flushReads(true)
  }
}
