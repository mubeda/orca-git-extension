// Build a PATH with gh and glab hidden without dropping shared system directories
// (such as /usr/bin on Linux where gh and git live side by side).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HIDDEN = new Set([
  'gh', 'glab',
  'gh.exe', 'glab.exe',
  'gh.cmd', 'glab.cmd',
  'gh.bat', 'glab.bat',
  'gh.shim', 'glab.shim'
])
const isHidden = (name) => HIDDEN.has(name.toLowerCase())
const isGitBin = (name) => {
  const lower = name.toLowerCase()
  return lower === 'git' || lower === 'git.exe'
}

let shadowRoot = null
let shadowSeq = 0
const shadowedByRealDir = new Map()

function ensureShadowRoot() {
  if (!shadowRoot) {
    shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitx-noclis-'))
    process.once('exit', () => {
      try { fs.rmSync(shadowRoot, { recursive: true, force: true }) } catch {}
    })
  }
  return shadowRoot
}

function hasHiddenEntry(dir, entries) {
  for (const name of entries) {
    if (!isHidden(name)) continue
    try {
      if (fs.statSync(path.join(dir, name)).isFile()) return true
    } catch {}
  }
  return false
}

function mirrorEntry(src, dst, { symlinkSync, linkSync, copyFileSync }) {
  try {
    symlinkSync(src, dst)
    return true
  } catch {}

  let st
  try { st = fs.statSync(src) } catch { return true } // skip dangling symlinks
  if (st.isDirectory()) {
    if (process.platform === 'win32') {
      try { symlinkSync(src, dst, 'junction') } catch {}
    }
    return true // subdirectories in a PATH dir are not executables
  }
  if (!st.isFile()) return true

  try {
    linkSync(src, dst)
    return true
  } catch {}
  try {
    copyFileSync(src, dst)
    return true
  } catch {
    return false
  }
}

export function cleanPathWithoutForgeCli(rawPath = process.env.PATH || '', opts = {}) {
  const {
    cache = true,
    symlinkSync = fs.symlinkSync,
    linkSync = fs.linkSync,
    copyFileSync = fs.copyFileSync
  } = opts
  const ops = { symlinkSync, linkSync, copyFileSync }
  const dirs = rawPath.split(path.delimiter).filter(Boolean)
  const out = []
  for (const d of dirs) {
    let real
    try { real = fs.realpathSync(d) } catch {
      out.push(d)
      continue
    }
    let entries
    try { entries = fs.readdirSync(real) } catch {
      out.push(d)
      continue
    }
    if (!hasHiddenEntry(real, entries)) {
      out.push(d)
      continue
    }
    if (cache && shadowedByRealDir.has(real)) {
      const existing = shadowedByRealDir.get(real)
      if (existing) out.push(existing)
      continue
    }
    const kept = entries.filter((name) => !isHidden(name))
    if (kept.length === 0) {
      if (cache) shadowedByRealDir.set(real, null)
      continue
    }
    const root = ensureShadowRoot()
    const shadow = path.join(root, `d${shadowSeq++}`)
    fs.mkdirSync(shadow, { recursive: true })
    let ok = true
    for (const name of kept) {
      if (!mirrorEntry(path.join(real, name), path.join(shadow, name), ops)) {
        ok = false
        break
      }
    }
    if (ok) {
      if (cache) shadowedByRealDir.set(real, shadow)
      out.push(shadow)
    } else {
      try { fs.rmSync(shadow, { recursive: true, force: true }) } catch {}
      // Fail closed: never put a directory containing gh/glab back on PATH.
      if (kept.some(isGitBin)) {
        throw new Error(`cleanPathWithoutForgeCli: failed to isolate gh/glab in ${d} without losing git`)
      }
      if (cache) shadowedByRealDir.set(real, null)
    }
  }
  return out.join(path.delimiter)
}

export function findChrome() {
  if (process.env.CHROME) return process.env.CHROME
  if (process.platform === 'win32') return 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  if (process.platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  for (const p of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(p)) return p
  }
  return '/usr/bin/google-chrome'
}
