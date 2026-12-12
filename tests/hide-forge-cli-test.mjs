// Unit tests for tests/hide-forge-cli.mjs: node tests/hide-forge-cli-test.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cleanPathWithoutForgeCli } from './hide-forge-cli.mjs'

let fails = 0
const ok = (cond, name, extra = '') => {
  if (!cond) fails++
  console.log(`${cond ? 'PASS' : 'FAIL'} hide-forge-cli ${name}${extra && !cond ? ' :: ' + extra : ''}`)
}

const W = fs.mkdtempSync(path.join(os.tmpdir(), 'gitx-hide-cli-test-'))
const cleanup = () => {
  try { fs.rmSync(W, { recursive: true, force: true }) } catch {}
}

try {
  // 1. Mixed dir (git + gh + GH + glab): shadow keeps git and drops every case variant of gh/glab
  {
    const d = path.join(W, 'mixed')
    fs.mkdirSync(d)
    fs.writeFileSync(path.join(d, 'git'), '#!/bin/sh\n')
    fs.writeFileSync(path.join(d, 'gh'), '#!/bin/sh\n')
    fs.writeFileSync(path.join(d, 'GH'), '#!/bin/sh\n')
    fs.writeFileSync(path.join(d, 'Glab'), '#!/bin/sh\n')
    const out = cleanPathWithoutForgeCli(d, { cache: false })
    const dirs = out.split(path.delimiter).filter(Boolean)
    ok(dirs.length === 1 && dirs[0] !== d, 'mixed dir uses shadow directory', `got ${out}`)
    const entries = dirs.length === 1 ? fs.readdirSync(dirs[0]) : []
    ok(entries.includes('git'), 'shadow keeps git', `entries=${entries}`)
    ok(!entries.some((e) => e.toLowerCase() === 'gh' || e.toLowerCase() === 'glab'), 'shadow excludes case variants of gh and glab', `entries=${entries}`)
  }

  // 2. Dir with ONLY uppercase GH + git (case-insensitive filesystem scenario)
  {
    const d = path.join(W, 'upper-only')
    fs.mkdirSync(d)
    fs.writeFileSync(path.join(d, 'git'), '#!/bin/sh\n')
    fs.writeFileSync(path.join(d, 'GH'), '#!/bin/sh\n')
    const out = cleanPathWithoutForgeCli(d, { cache: false })
    const dirs = out.split(path.delimiter).filter(Boolean)
    ok(dirs.length === 1 && dirs[0] !== d, 'uppercase GH triggers shadowing even on case-sensitive fs', `got ${out}`)
    const entries = dirs.length === 1 ? fs.readdirSync(dirs[0]) : []
    ok(entries.includes('git') && !entries.includes('GH'), 'uppercase GH excluded and git kept', `entries=${entries}`)
  }

  // 3. Symlink failure (Windows without Developer Mode) falls back to hard link / copy, never original dir
  {
    const d = path.join(W, 'no-symlink')
    fs.mkdirSync(d)
    fs.writeFileSync(path.join(d, 'git.exe'), 'git-bin')
    fs.writeFileSync(path.join(d, 'git.shim'), 'path = C:\\git.exe\n')
    fs.writeFileSync(path.join(d, 'gh.exe'), 'gh-bin')
    fs.writeFileSync(path.join(d, 'gh.shim'), 'path = C:\\gh.exe\n')
    const denySymlink = () => {
      const e = new Error('EPERM: operation not permitted, symlink')
      e.code = 'EPERM'
      throw e
    }
    const out = cleanPathWithoutForgeCli(d, { cache: false, symlinkSync: denySymlink })
    const dirs = out.split(path.delimiter).filter(Boolean)
    ok(dirs.length === 1 && dirs[0] !== d, 'symlink EPERM never returns original dir containing gh', `got ${out}`)
    const entries = dirs.length === 1 ? fs.readdirSync(dirs[0]) : []
    ok(entries.includes('git.exe') && entries.includes('git.shim'), 'fallback preserves git.exe and git.shim', `entries=${entries}`)
    ok(!entries.some((e) => /^gh(\.|$)/i.test(e)), 'fallback never copies gh.exe or gh.shim', `entries=${entries}`)
  }

  // 4. Symlink AND hard-link failure (cross-volume Windows) falls back to file copy, never original dir
  {
    const d = path.join(W, 'cross-vol')
    fs.mkdirSync(d)
    fs.writeFileSync(path.join(d, 'git.exe'), 'git-bin')
    fs.writeFileSync(path.join(d, 'gh.exe'), 'gh-bin')
    const fail = (code) => () => {
      const e = new Error(code)
      e.code = code
      throw e
    }
    const out = cleanPathWithoutForgeCli(d, { cache: false, symlinkSync: fail('EPERM'), linkSync: fail('EXDEV') })
    const dirs = out.split(path.delimiter).filter(Boolean)
    ok(dirs.length === 1 && dirs[0] !== d, 'symlink+link failure uses copy shadow, not original dir', `got ${out}`)
    const entries = dirs.length === 1 ? fs.readdirSync(dirs[0]) : []
    ok(entries.includes('git.exe') && !entries.includes('gh.exe'), 'copy shadow keeps git.exe and hides gh.exe', `entries=${entries}`)
  }

  // 5. Total shadow failure with git present throws (fail-closed) rather than exposing gh/glab
  {
    const d = path.join(W, 'all-fail-git')
    fs.mkdirSync(d)
    fs.writeFileSync(path.join(d, 'git.exe'), 'git-bin')
    fs.writeFileSync(path.join(d, 'gh.exe'), 'gh-bin')
    const fail = () => { throw new Error('EPERM') }
    let threw = false
    let returned = null
    try {
      returned = cleanPathWithoutForgeCli(d, { cache: false, symlinkSync: fail, linkSync: fail, copyFileSync: fail })
    } catch {
      threw = true
    }
    ok(threw && returned === null, 'total shadow failure with git throws instead of restoring dir with gh', `threw=${threw} returned=${returned}`)
  }

  // 6. Total shadow failure without git drops the dir cleanly (never exposes gh/glab)
  {
    const d = path.join(W, 'all-fail-nogit')
    fs.mkdirSync(d)
    fs.writeFileSync(path.join(d, 'other'), 'x')
    fs.writeFileSync(path.join(d, 'gh'), 'gh-bin')
    const fail = () => { throw new Error('EPERM') }
    const out = cleanPathWithoutForgeCli(d, { cache: false, symlinkSync: fail, linkSync: fail, copyFileSync: fail })
    ok(out === '', 'total shadow failure without git drops the dir', `got ${out}`)
  }
} finally {
  cleanup()
}

if (fails) {
  console.log(`hide-forge-cli: ${fails} failed`)
  process.exit(1)
}
console.log('hide-forge-cli: all passed')
