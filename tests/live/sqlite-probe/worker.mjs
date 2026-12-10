import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let pingTimer = null
let warningHandler = null

export default async function activate(orca) {
  const nodeVersion = process.versions.node

  orca.panels.handle('probe.fail', () => {
    throw Object.assign(new Error('probe says wait until 10:30'), { code: 'HOLD', until: 1 })
  })

  orca.panels.handle('probe.report', (data) => {
    orca.log(`probe panel-report ${JSON.stringify(data)}`)
    return { ok: true }
  })

  warningHandler = (warning) => {
    orca.log(`probe warning node=${nodeVersion} name=${warning.name} message=${warning.message}`)
  }
  process.on('warning', warningHandler)

  const step = async (name, fn) => {
    const t0 = performance.now()
    const detail = await fn()
    const ms = (performance.now() - t0).toFixed(2)
    orca.log(`probe sqlite step=${name} ms=${ms} node=${nodeVersion}${detail ? ` ${detail}` : ''}`)
  }

  let currentStep = 'import'
  let dir = null
  let db = null
  let db2 = null
  try {
    let DatabaseSync
    await step('import', async () => {
      const mod = await import('node:sqlite')
      DatabaseSync = mod.DatabaseSync
    })

    currentStep = 'open'
    let dbPath
    await step('open', () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-control-sqlite-probe-'))
      dbPath = path.join(dir, 'probe.sqlite')
      db = new DatabaseSync(dbPath)
      return `dir=${dir}`
    })

    currentStep = 'wal'
    await step('wal', () => {
      const row = db.prepare('PRAGMA journal_mode=WAL').get()
      const mode = String(row?.journal_mode || '').toLowerCase()
      if (mode !== 'wal') throw new Error(`expected journal_mode=wal, got ${mode || 'unknown'}`)
      return `mode=${mode}`
    })

    currentStep = 'create'
    await step('create', () => {
      db.exec('CREATE TABLE items (k TEXT PRIMARY KEY, v TEXT NOT NULL)')
    })

    currentStep = 'write-1000'
    await step('write-1000', () => {
      const payload = 'x'.repeat(2048)
      const insert = db.prepare('INSERT INTO items (k, v) VALUES (?, ?)')
      db.exec('BEGIN')
      try {
        for (let i = 0; i < 1000; i++) insert.run(`k-${i}`, payload)
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      return 'rows=1000 bytes=2048'
    })

    currentStep = 'read-one'
    await step('read-one', () => {
      const row = db.prepare('SELECT k, length(v) AS len FROM items WHERE k = ?').get('k-42')
      if (!row || row.k !== 'k-42' || row.len !== 2048) throw new Error(`unexpected row: ${JSON.stringify(row)}`)
      return `key=${row.k} len=${row.len}`
    })

    currentStep = 'close'
    await step('close', () => {
      db.close()
      db = null
    })

    currentStep = 'reopen'
    await step('reopen', () => {
      db2 = new DatabaseSync(dbPath)
    })

    currentStep = 'count'
    await step('count', () => {
      const row = db2.prepare('SELECT count(*) AS n FROM items').get()
      if (!row || row.n !== 1000) throw new Error(`unexpected count: ${JSON.stringify(row)}`)
      db2.close()
      db2 = null
      return `count=${row.n}`
    })

    orca.log(`probe sqlite done=ok node=${nodeVersion} dir=${dir}`)
  } catch (err) {
    try { db?.close() } catch {}
    try { db2?.close() } catch {}
    orca.log(`probe sqlite done=fail step=${currentStep} node=${nodeVersion} error=${err?.message || String(err)}`)
  }

  let seq = 0
  pingTimer = setInterval(() => {
    seq += 1
    orca.panels.post('probe.ping', { seq, at: Date.now() })
  }, 2000)
}

export function deactivate() {
  if (pingTimer) {
    clearInterval(pingTimer)
    pingTimer = null
  }
  if (warningHandler) {
    process.off('warning', warningHandler)
    warningHandler = null
  }
}
