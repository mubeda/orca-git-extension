// Git Control worker: runs git for the panel. No dependencies, plain Node.
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { collect as collectProc, commandLine, currentHost, fsx, hostKey, hpath, inRepo, isLocator, locator, onHost, parseLocator, remote, findRepos, setDestinationResolver, sshDestination, sshConfigAlias, sshConfigAliases, sshResolve, toLocator } from './hosts.mjs'
import { createBudget, classifyLimit, classifyCli, HoldError, BudgetError, BITBUCKET_HOURLY } from './budget.mjs'
import { openCache, cacheDir, fingerprint, newSalt, cacheKey, loginPrefix } from './cache.mjs'

// Orca starts workers with a minimal environment. git (global config, credential helpers) and
// the Orca CLI need the usual user folders, so fill in whatever is missing.
const home = os.homedir()
const BASE_ENV = { ...process.env }
BASE_ENV.HOME ||= home
if (process.platform === 'win32') {
  BASE_ENV.USERPROFILE ||= home
  BASE_ENV.APPDATA ||= path.join(home, 'AppData', 'Roaming')
  BASE_ENV.LOCALAPPDATA ||= path.join(home, 'AppData', 'Local')
}

const NET_TIMEOUT = 110_000 // panel requests time out at 120 s
const LOCAL_TIMEOUT = 30_000

class GitError extends Error {
  constructor(message) {
    super(message)
    this.code = 'action_failed'
  }
}

/**
 * Run git and resolve with stdout; rejects with stderr on a non-zero exit unless `okCodes` allows it. When another git (an agent in a terminal, an editor) holds the repository lock for a
 * moment, wait and try again instead of failing.
 */
async function git(cwd, args, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await gitOnce(cwd, args, opts)
    } catch (e) {
      if (attempt < 4 && /index\.lock': File exists|Unable to create '.*\.lock'/.test(e.message)) {
        await new Promise((res) => setTimeout(res, 250 * (attempt + 1)))
        continue
      }
      throw e
    }
  }
}

/** The last git commands, newest last, for the command log; anything that looks like a secret is masked. */
const CMD_LOG = []
const QUIET_GIT = new Set(['diff-tree', 'status', 'log', 'rev-parse', 'for-each-ref', 'show', 'diff', 'config', 'rev-list', 'cat-file', 'ls-files', 'name-rev', 'worktree', 'stash', 'remote', 'reflog', 'branch', 'tag', 'merge-base', 'ls-tree', 'blame', 'check-ignore', 'credential', 'var', 'symbolic-ref', 'describe', 'shortlog', 'count-objects', 'merge-file', 'hash-object', 'ls-remote'])
const SECRET = /(token|password|passwd|secret|authorization|private-token|extraheader)/i
function logCmd(args, code, ms, host) {
  // our own plumbing (-c core.editor=true, the rebase plan's sequence editor) is not what the person ran
  const plain = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' && /^(core\.editor|sequence\.editor)=/.test(args[i + 1] || '')) i++
    else plain.push(args[i])
  }
  args = plain
  const shown = args.map((a) => (SECRET.test(a) ? a.replace(/=.*/, '=•••') : a))
  CMD_LOG.push({ at: Date.now(), host: host || undefined, cmd: 'git ' + shown.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' '), code, ms })
  if (CMD_LOG.length > 150) CMD_LOG.splice(0, CMD_LOG.length - 150)
}
/**
 * Git takes GIT_EDITOR and GIT_SEQUENCE_EDITOR before `-c core.editor` / `-c sequence.editor` (git-var(1)),
 * so one set where Orca started, or in a server's login shell, would win over ours (GIT_EDITOR=false
 * stopped Commit merge; vim or `code --wait` would be opened). Our editor goes in both places.
 * Only the leading `-c` pairs count: they are git's own options, not a message or a path further on.
 */
const EDITOR_VARS = { 'core.editor': 'GIT_EDITOR', 'sequence.editor': 'GIT_SEQUENCE_EDITOR' }
function editorEnv(args) {
  const env = {}
  for (let i = 0; args[i] === '-c'; i += 2) {
    const m = /^(core\.editor|sequence\.editor)=([\s\S]*)$/.exec(args[i + 1] || '')
    if (m) env[EDITOR_VARS[m[1]]] = m[2]
  }
  return env
}
function gitOnce(cwd, args, { input, timeout = LOCAL_TIMEOUT, okCodes = [0], signal, env, raw } = {}) {
  const t0 = Date.now()
  const host = currentHost()
  const gitEnv = {
    GIT_TERMINAL_PROMPT: '0', // never hang waiting for a password prompt
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    ...editorEnv(args),
    ...env
  }
  const opts = { input, timeout, signal, maxBytes: 8 * 1024 * 1024, what: `git ${args[0]}` } // keep answers well under the 1 MiB-ish budget after trimming
  // On an SSH host: the same git command line, run there in the repository's folder.
  const run = host
    ? remote(host, commandLine('git', args, { cwd, env: gitEnv }), opts)
    : collectProc('git', args, { ...opts, cwd, env: { ...BASE_ENV, ...gitEnv } })
  return run.then((r) => {
    // everyday reads (status, log, refs…) would bury the commands people ran; keep the ones that change things
    if (!QUIET_GIT.has(args[0])) logCmd(args, r.code, Date.now() - t0, host)
    if (r.spawnError) throw new GitError(r.spawnError.code === 'ENOENT' ? 'git was not found on PATH' : r.spawnError.message)
    if (r.killedFor) throw new GitError(r.killedFor)
    if (host && r.code === 127 && !r.out.length) throw new GitError(`git was not found on ${host} (${r.err || 'command not found'})`)
    if (okCodes.includes(r.code)) return raw ? r.out : r.out.toString('utf8')
    const stdout = r.out.toString('utf8')
    throw new GitError(r.err || stdout.trim() || `git ${args[0]} failed (exit ${r.code})`)
  })
}

const net = { timeout: NET_TIMEOUT }
const req = (v, name) => {
  if (typeof v !== 'string' || !v.trim()) throw new GitError(`${name} is required`)
  if (v.startsWith('-')) throw new GitError(`${name} may not start with "-"`)
  return v.trim()
}
const files = (list) => {
  if (!Array.isArray(list) || !list.length) throw new GitError('no files given')
  return list.map(String)
}
const trunc = (s, max = 400_000) =>
  s.length > max ? s.slice(0, max) + '\n… (truncated)' : s

// ---------- repository ----------

// --git-dir and --show-toplevel never change for a folder: ask git once per repository.
const repoPaths = new Map()
async function paths(repo) {
  const k = hostKey(repo)
  let p = repoPaths.get(k)
  if (!p) {
    p = git(repo, ['rev-parse', '--git-dir', '--show-toplevel']).then((out) => {
      const [d, top] = out.trim().split(/\r?\n/)
      return { gitDir: hpath().resolve(repo, d), toplevel: top || repo }
    })
    repoPaths.set(k, p)
    p.catch(() => repoPaths.delete(k))
  }
  return p
}
async function gitDir(repo) {
  return (await paths(repo)).gitDir
}

/**
 * The two sides of a merge, rebase, cherry-pick or revert in progress, by name, so conflicts read as
 * "Current (main)" and "Incoming (feature-x)". Current is always what HEAD holds (git's "ours").
 */
async function stateSides(repo, d, state, branch) {
  const P = hpath()
  const read = async (f) => (await fsx.read(P.join(d, f), 'utf8').catch(() => '')).trim()
  const nameOf = async (sha) => (sha ? (await git(repo, ['name-rev', '--name-only', '--no-undefined', '--exclude=refs/stash', sha]).catch(() => '')).trim().replace(/^(remotes\/|tags\/)/, '').replace(/\^0$/, '') || sha.slice(0, 7) : '')
  const subject = async (sha) => (await git(repo, ['log', '-1', '--format=%s', sha]).catch(() => '')).trim()
  if (state === 'merge') {
    const msg = (await read('MERGE_MSG')).split('\n')[0]
    const m = msg.match(/^Merge (?:remote-tracking )?(branch|tag|commit) '([^']+)'/)
    return { current: branch || 'HEAD', incoming: m ? m[2] : await nameOf((await read('MERGE_HEAD')).split('\n')[0]), incomingKind: m ? m[1] : 'commit' }
  }
  if (state === 'rebase') {
    const dir = (await fsx.exists(P.join(d, 'rebase-merge'))) ? 'rebase-merge' : 'rebase-apply'
    const [headName, onto, stopped, rebaseHead] = await Promise.all([read(`${dir}/head-name`), read(`${dir}/onto`), read(`${dir}/stopped-sha`), read('REBASE_HEAD')])
    const head = headName.replace(/^refs\/heads\//, '')
    const stop = stopped || rebaseHead
    return { current: await nameOf(onto), incoming: head ? `${head}${stop ? ` @ ${stop.slice(0, 7)}` : ''}` : stop.slice(0, 7), incomingKind: 'commit', incomingSubject: stop ? await subject(stop) : '' }
  }
  const pick = await read(state === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD')
  return { current: branch || 'HEAD', incoming: pick.slice(0, 7), incomingKind: 'commit', incomingSubject: pick ? await subject(pick) : '' }
}

/** What is in the git folder that tells an operation is under way (one look, also on a remote host). */
async function gitDirMarks(repo) {
  const names = await fsx.readdir(await gitDir(repo)).catch(() => [])
  return new Set(names)
}
function stateOf(marks) {
  if (marks.has('rebase-merge') || marks.has('rebase-apply')) return 'rebase'
  if (marks.has('MERGE_HEAD')) return 'merge'
  if (marks.has('CHERRY_PICK_HEAD')) return 'cherry-pick'
  if (marks.has('REVERT_HEAD')) return 'revert'
  return null
}
async function repoState(repo) {
  return stateOf(await gitDirMarks(repo))
}

/** Whether Orca workspace `w` (its path a locator on a remote host) is the folder `p` of the current request. */
const isWorkspaceOf = (w, p) => norm(w.path) === norm(toLocator(hpath().resolve(String(p))))

/** A path for comparing; a relative one is taken against `base` (the repository). */
const norm = (p, base) => {
  if (isLocator(String(p))) return String(p).replace(/\/+$/, '') // a repository on another machine: compared as named
  const n = hpath().resolve(base || '', String(p)).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' && !currentHost() ? n.toLowerCase() : n
}
/** Find the entry in `list` whose path is `p` (directly, or once symlinks above the last component are resolved on the current host). */
async function findByPath(list, p, base) {
  const real = async (q, b) => {
    if (isLocator(String(q))) return norm(q)
    const hp = hpath()
    const resolved = hp.resolve(b || '', String(q))
    const dir = hp.dirname(resolved)
    if (dir === resolved) return norm(resolved)
    const realDir = await fsx.realpath(dir).catch(() => dir)
    return norm(hp.join(realDir, hp.basename(resolved)))
  }
  const items = list.filter((x) => x?.path)
  const direct = norm(p, base)
  const hit = items.find((x) => norm(x.path) === direct)
  if (hit) return hit
  const target = await real(p, base)
  if (target !== direct) {
    const byReal = items.find((x) => norm(x.path) === target)
    if (byReal) return byReal
  }
  const reals = await Promise.all(items.map((x) => real(x.path)))
  return items[reals.indexOf(target)] || null
}

let wsCache = null
async function listWorkspaces(orca) {
  if (wsCache && Date.now() - wsCache.at < 10000) return wsCache.list
  const list = await listWorkspacesUncached(orca)
  if (list.length) wsCache = { at: Date.now(), list } // an empty answer (Orca not ready yet) is not kept
  return list
}
async function listWorkspacesUncached(orca) {
  if (!orca.host.has('workspace.list')) return []
  try {
    const { workspaces } = await orca.host.call('workspace.list', {})
    // This machine's workspaces, and those on SSH hosts (named by a locator; git runs there over ssh).
    // A paired Orca server ("runtime:") is listed when ssh has a way to its machine, see runtimeHosts.
    // Orca's list holds none of a paired server's workspaces, so those are asked from that server.
    const runtimes = await runtimeHosts()
    const list = []
    const seen = new Set() // should Orca's own list ever hold a paired server's rows, each shows once
    for (const w of [...workspaces, ...(await runtimeWorkspaces(runtimes))]) {
      const host = sshTargetOf(w.hostId, runtimes)
      if (host === undefined || (w.id && seen.has(w.id))) continue
      if (w.id) seen.add(w.id)
      list.push({ ...w, path: host ? locator(host, w.path) : w.path, host: host || undefined, hostLabel: host ? (await serverName(host)).name : undefined })
    }
    // Orca names a workspace after its branch; the repository's name comes from its shared git folder
    // (".../ecustom-web/.git" → "ecustom-web"), the same for every worktree of that repository.
    await Promise.all(
      list.map((w) =>
        inRepo(w.path, async (dir) => {
          const out = await gitOnce(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], { timeout: 8000 }).catch(() => '')
          const [common, top] = out.trim().split(/\r?\n/)
          if (!common) return
          const P = hpath()
          const c = common.replace(/[\\/]+$/, '')
          w.repoName = P.basename(/[\\/]\.git$/i.test(c) ? P.dirname(c) : c).replace(/\.git$/i, '')
          w.main = !!top && P.resolve(P.dirname(c)).toLowerCase() === P.resolve(top).toLowerCase()
        })
      )
    )
    return list
  } catch {
    return []
  }
}

// ---------- SSH hosts ----------
// Orca names a host "local", "ssh:<target id>" or "runtime:<environment id>". Git Control reaches an SSH
// target with the system ssh, by the name Orca shows for it (normally the ~/.ssh/config alias it was
// imported from); when that is an address, the ~/.ssh/config alias that logs in to it.

/** The SSH target id of an Orca host id; null for this machine; undefined for a host Git Control cannot reach. */
function sshTargetOf(hostId, runtimes = {}) {
  if (!hostId || hostId === 'local') return null
  if (hostId.startsWith('runtime:')) return runtimes[hostId.slice(8)]
  if (!hostId.startsWith('ssh:')) return undefined
  try {
    return decodeURIComponent(hostId.slice(4)) || undefined
  } catch {
    return undefined
  }
}
/** Orca's SSH targets, as `orca host list` shows them: [{ id, name }]. */
function sshTargets() {
  return onHost(null, () =>
    memo('sshTargets', 60_000, async () => {
      const r = await runProc(ORCA_BIN, ['host', 'list', '--json'], { timeout: 15_000 }).catch(() => null)
      try {
        const hosts = JSON.parse(r?.stdout || '').result?.hosts || []
        return hosts.filter((h) => h.kind === 'ssh' && h.id).map((h) => ({ id: String(h.id), name: String(h.name || h.id) }))
      } catch {
        return []
      }
    })
  )
}
/**
 * An answer that only changes with Orca's own setup (paired servers and their workspaces), kept apart
 * from `memo`, whose answers every change to a repository clears: Orca's CLI takes a moment to answer
 * (~0.4 s), and a paired server that is off or slow must not hold up opening Git Control. It is asked
 * at most once every `ms`; once there is an answer (or a failed ask), the last answer is given at once
 * while the next is asked for in the background. Only the very first is waited for.
 */
function lasting(ms, ask) {
  let value
  let has = false
  let at = 0
  let pending = null
  return () => {
    if (!pending && Date.now() - at >= ms) {
      at = Date.now() // asked again `ms` later, whether it answered or not
      pending = Promise.resolve()
        .then(ask)
        .then((v) => (value = v), () => {}) // a failed ask keeps the last answer
        .finally(() => ((has = true), (pending = null)))
    }
    return has ? value : pending.then(() => value)
  }
}
/**
 * Paired Orca servers that ssh can reach, { [environment id]: host }: the SSH target Orca deployed the
 * server over, else the address it is paired at. The worker runs on the desktop for these too, and the
 * plugin API cannot run a command there, so git goes over ssh as for any other server.
 */
const pairedServers = lasting(60_000, async () => {
  const r = await runProc(ORCA_BIN, ['environment', 'list', '--json'], { timeout: 15_000 })
  const map = {}
  for (const e of JSON.parse(r.stdout || '').result?.environments || []) {
    const ep = e.endpoints?.find((x) => x.id === e.preferredEndpointId) || e.endpoints?.[0]
    let addr = ''
    try {
      addr = new URL(ep.endpoint).hostname
    } catch {}
    // a loopback address is a tunnel on this machine, not where the server is
    const host = e.orcadDeployment?.sshTargetId || (/^(localhost$|127\.|\[?::1)/.test(addr) ? '' : addr)
    if (e.id && host) map[e.id] = String(host)
  }
  return map
})
const runtimeHosts = async () => (await pairedServers()) || {}
/** The workspaces of the paired Orca servers in `runtimes`, as `workspace.list` rows (5 s at most per server). */
const runtimeLists = new Map() // environment id -> its lasting list
function runtimeWorkspacesOf(env) {
  if (!runtimeLists.has(env))
    runtimeLists.set(
      env,
      lasting(60_000, async () => {
        const r = await runProc(ORCA_BIN, ['worktree', 'list', '--json', '--environment', env], { timeout: 5000 })
        return JSON.parse(r.stdout || '')
          .result.worktrees.filter((w) => w.id && w.path && !w.isArchived)
          .map((w) => ({ id: w.id, kind: 'worktree', name: w.displayName || '', path: w.path, branch: (w.branch || '').replace(/^refs\/heads\//, '') || null, hostId: `runtime:${env}` }))
      })
    )
  return runtimeLists.get(env)()
}
async function runtimeWorkspaces(runtimes) {
  return (await Promise.all(Object.keys(runtimes).map(async (env) => (await runtimeWorkspacesOf(env)) || []))).flat()
}
async function hostLabel(host) {
  return (await sshTargets()).find((t) => t.id === host)?.name || host
}
/**
 * How a server is shown: its ~/.ssh/config alias when Orca names it by address ("172.26.166.220" →
 * "office-server"), else Orca's name. `orcaName` keeps Orca's name when the two differ.
 */
async function serverName(host) {
  const label = await hostLabel(host)
  const alias = await sshConfigAlias(label).catch(() => label)
  return alias !== label && !/^ssh:\/\//.test(alias) ? { name: alias, orcaName: label } : { name: label, orcaName: null }
}
/**
 * The ssh destination for a host: the name Orca shows for it (or what was typed); an address there
 * becomes the ~/.ssh/config alias that logs in to it, when there is one.
 */
async function destinationFor(host) {
  return sshConfigAlias(await hostLabel(host))
}
setDestinationResolver(destinationFor)

// ---------- servers: SSH hosts whose repositories the picker lists ----------
// Every SSH host set up in Orca is a server here, and so is any ssh destination added in Git Control.
// Each is searched for Git repositories (the home folder by default), so its projects show up in the
// repository menu without opening each one in Orca first.

const SERVERS_KEY = 'servers.v1' // { manual: [destination], prefs: { [id]: { roots, hidden } } }
const SCANS_KEY = 'serverScans.v1' // { [id]: { at, dirs, error } }: shown at once after a restart
const DEFAULT_ROOTS = ['~']
const SCAN_TTL = 5 * 60_000
const OWNED_TARGET = /^(runtime-ssh-|machine-)/ // Orca's own VMs and machines: not the person's servers

async function storageGet(key) {
  if (!ORCA?.host.has('storage.get')) return null
  try {
    return (await ORCA.host.call('storage.get', { key })).value ?? null
  } catch {
    return null
  }
}
async function storageSet(key, value) {
  if (ORCA?.host.has('storage.set')) await ORCA.host.call('storage.set', { key, value })
}
async function serverConfig() {
  const c = (await storageGet(SERVERS_KEY)) || {}
  return { manual: Array.isArray(c.manual) ? c.manual.map(String) : [], prefs: c.prefs && typeof c.prefs === 'object' ? c.prefs : {} }
}
const cleanRoots = (roots) => {
  const list = (Array.isArray(roots) ? roots : String(roots || '').split(/[;\n]+/)).map((r) => String(r).trim()).filter(Boolean)
  for (const r of list) if (!/^(~(\/|$)|\/)/.test(r)) throw new GitError(`"${r}" is not a folder on the server: start it with / or ~`)
  return list.length ? [...new Set(list)].slice(0, 20) : DEFAULT_ROOTS
}

let scans = null // id -> { at, dirs, error, running }
async function scanState() {
  if (!scans) {
    scans = new Map()
    const saved = (await storageGet(SCANS_KEY)) || {}
    for (const [id, v] of Object.entries(saved)) if (v && Array.isArray(v.dirs)) scans.set(id, { at: +v.at || 0, dirs: v.dirs.map(String), error: v.error || null })
  }
  return scans
}
let saveScansTimer = null
function saveScans() {
  clearTimeout(saveScansTimer)
  saveScansTimer = setTimeout(() => {
    const out = {}
    for (const [id, v] of scans) out[id] = { at: v.at, dirs: v.dirs.slice(0, 2000), error: v.error }
    storageSet(SCANS_KEY, out).catch(() => {})
  }, 500)
  saveScansTimer.unref?.()
}

/** Every server: Orca's SSH hosts and the ones added here, with where to look and what was found. */
async function serverList() {
  const [cfg, targets, state] = await Promise.all([serverConfig(), sshTargets(), scanState()])
  const list = targets.filter((t) => !OWNED_TARGET.test(t.id)).map((t) => ({ id: t.id, label: t.name, source: 'orca' }))
  for (const d of cfg.manual) if (!list.some((x) => x.id === d)) list.push({ id: d, label: d, source: 'manual' })
  const names = await Promise.all(list.map((x) => serverName(x.id)))
  return list.map((x, i) => {
    const pref = cfg.prefs[x.id] || {}
    const st = state.get(x.id)
    return {
      ...x,
      label: names[i].name,
      orcaName: names[i].orcaName,
      roots: Array.isArray(pref.roots) && pref.roots.length ? pref.roots : DEFAULT_ROOTS,
      hidden: !!pref.hidden,
      scanning: !!st?.running,
      scannedAt: st?.at || null,
      repoCount: st?.dirs?.length ?? null,
      error: st?.error || null
    }
  })
}

/** Look for repositories on one server again (unless a recent answer is good enough). */
async function scanServer(server, { force = false } = {}) {
  const state = await scanState()
  const cur = state.get(server.id)
  if (cur?.running) return cur.running
  if (!force && cur?.at && Date.now() - cur.at < SCAN_TTL) return cur
  const running = onHost(server.id, () => findRepos(server.roots))
    .then(
      (dirs) => ({ at: Date.now(), dirs, error: null }),
      (e) => ({ at: Date.now(), dirs: cur?.dirs || [], error: e.message })
    )
    .then((r) => {
      state.set(server.id, r)
      saveScans()
      return r
    })
  state.set(server.id, { ...(cur || { dirs: [] }), running })
  return running
}

/** The repositories found on the servers that are not hidden, named by locator. */
async function serverRepos({ refresh = false, wait = 1500 } = {}) {
  const servers = (await serverList()).filter((x) => !x.hidden)
  const all = Promise.all(servers.map((x) => scanServer(x, { force: refresh })))
  // answer with what is known; a scan that takes longer reports back on the next call
  await Promise.race([all, new Promise((res) => setTimeout(res, wait).unref?.())])
  const state = await scanState()
  const repos = []
  for (const x of servers)
    for (const dir of state.get(x.id)?.dirs || [])
      repos.push({ id: `server:${locator(x.id, dir)}`, kind: 'folder', name: path.posix.basename(dir), repoName: path.posix.basename(dir), path: locator(x.id, dir), branch: null, host: x.id, hostLabel: x.label, discovered: true })
  return { servers: await serverList(), repos }
}

async function serverUpdate(id, change) {
  const cfg = await serverConfig()
  if (change.remove) {
    cfg.manual = cfg.manual.filter((d) => d !== id)
    delete cfg.prefs[id]
    ;(await scanState()).delete(id)
    saveScans()
  } else {
    if (change.add && !cfg.manual.includes(id)) cfg.manual.push(id)
    const pref = { ...(cfg.prefs[id] || {}) }
    if (change.roots !== undefined) pref.roots = cleanRoots(change.roots)
    if (change.hidden !== undefined) pref.hidden = !!change.hidden
    cfg.prefs[id] = pref
    if (change.roots !== undefined) (await scanState()).delete(id) // other folders: look again
  }
  await storageSet(SERVERS_KEY, cfg)
  shortMemo.clear() // the add-server suggestions mark which hosts are servers
  forgetFocusCaches()
}

/**
 * The ~/.ssh/config hosts to offer when adding a server: each with where it connects
 * ("frank@10.0.0.5:2222") and whether it already is a server by that name.
 */
function sshAliasChoices() {
  return onHost(null, () =>
    memo('sshAliasChoices', 60_000, async () => {
      const aliases = sshConfigAliases().slice(0, 100)
      const servers = await serverList()
      const where = []
      for (let i = 0; i < aliases.length; i += 8) where.push(...(await Promise.all(aliases.slice(i, i + 8).map((a) => sshResolve(a).catch(() => null)))))
      const taken = new Set(servers.map((x) => x.label.toLowerCase()))
      for (const x of servers) if (x.orcaName) taken.add(x.orcaName.toLowerCase())
      return aliases.map((name, i) => {
        const g = where[i]
        const detail = g ? `${g.user ? g.user + '@' : ''}${g.hostname}${g.port && g.port !== '22' ? ':' + g.port : ''}` : ''
        return { name, detail, added: taken.has(name.toLowerCase()) }
      })
    })
  )
}

/** Add a server by ssh destination: it must log in without a password; then its repositories are found. */
async function serverAdd({ dest, roots }) {
  const d = sshDestination(String(dest || '').trim()) // validates
  const targets = await sshTargets()
  if (targets.some((t) => t.id === d || t.name.toLowerCase() === d.toLowerCase())) throw new GitError(`${d} is already a server (from Orca)`)
  const r = await onHost(d, () => remote(d, 'git --version'))
  if (r.code !== 0) throw new GitError(`${d} answers over ssh, but git is not installed there (${r.err || `exit ${r.code}`})`)
  await serverUpdate(d, { add: true, roots: roots ?? DEFAULT_ROOTS })
  const server = (await serverList()).find((x) => x.id === d)
  const scan = await scanServer(server, { force: true })
  return { id: d, repoCount: scan.dirs.length, error: scan.error }
}

// The Orca CLI knows the exact focused worktree (`--worktree active`); the host API does not.
function orcaCli() {
  const exe = process.platform === 'win32' ? 'orca.exe' : 'orca'
  const dirs = [process.cwd(), path.dirname(process.execPath)]
  for (const d of dirs) {
    for (const p of [path.join(d, 'resources', 'bin', exe), path.join(d, '..', 'bin', exe)])
      if (existsSync(p)) return p
  }
  return 'orca' // on PATH
}
const ORCA_BIN = process.env.GIT_CONTROL_ORCA_BIN || orcaCli() // tests use a stand-in

/** Map terminal ids to their worktree paths with `orca terminal list --json` (cached briefly). */
let termCache = null
function terminalWorktrees() {
  if (termCache && Date.now() - termCache.at < 8000) return termCache.p
  const p = terminalWorktreesUncached()
  termCache = { at: Date.now(), p }
  return p // an empty map is cached too: no terminals is a normal answer
}
function forgetFocusCaches() {
  termCache = null
  wsCache = null
}
async function terminalWorktreesUncached() {
  const runtimesP = runtimeHosts() // not waited for here: the two CLI calls run side by side
  return new Promise((resolve) => {
    const child = /\.mjs$/.test(ORCA_BIN) ? spawn(process.execPath, [ORCA_BIN, 'terminal', 'list', '--json'], { windowsHide: true, env: BASE_ENV }) : spawn(ORCA_BIN, ['terminal', 'list', '--json'], { windowsHide: true, env: BASE_ENV })
    const out = []
    const timer = setTimeout(() => child.kill(), 5000)
    child.stdout.on('data', (d) => out.push(d))
    child.on('error', () => resolve({}))
    child.on('close', async () => {
      clearTimeout(timer)
      const runtimes = await runtimesP
      const map = {}
      try {
        const list = JSON.parse(Buffer.concat(out).toString('utf8')).result?.terminals || []
        for (const t of list) {
          const host = sshTargetOf(t.executionHostId, runtimes)
          if (t.handle && t.worktreePath && host !== undefined) map[t.handle] = host ? locator(host, t.worktreePath) : t.worktreePath
        }
      } catch {}
      resolve(map)
    })
  })
}

// ---------- status & diff ----------

function parseStatus(raw) {
  const parts = raw.split('\0')
  const res = { branch: null, oid: null, upstream: null, ahead: 0, behind: 0, files: [] }
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]
    if (!line) continue
    if (line.startsWith('# ')) {
      const [, key, ...rest] = line.split(' ')
      const val = rest.join(' ')
      if (key === 'branch.head') res.branch = val === '(detached)' ? null : val
      else if (key === 'branch.oid') res.oid = val === '(initial)' ? null : val
      else if (key === 'branch.upstream') res.upstream = val
      else if (key === 'branch.ab') {
        const m = val.match(/\+(\d+) -(\d+)/)
        if (m) [res.ahead, res.behind] = [+m[1], +m[2]]
      }
      continue
    }
    const kind = line[0]
    if (kind === '?') {
      res.files.push({ path: line.slice(2), x: '?', y: '?', untracked: true })
    } else if (kind === '1') {
      const f = line.split(' ')
      res.files.push({ path: f.slice(8).join(' '), x: f[1][0], y: f[1][1] })
    } else if (kind === '2') {
      const f = line.split(' ')
      const orig = parts[++i]
      res.files.push({ path: f.slice(9).join(' '), orig, x: f[1][0], y: f[1][1] })
    } else if (kind === 'u') {
      const f = line.split(' ')
      res.files.push({ path: f.slice(10).join(' '), x: f[1][0], y: f[1][1], conflict: true })
    }
  }
  return res
}

const STATUS_MAX = 3000
async function status(repo, { untracked = 'all' } = {}) {
  // One git process: --show-stash adds "# stash <n>" to the header (git 2.35+).
  const run = (u) => git(repo, ['status', '--porcelain=v2', '--branch', '--show-stash', '-z', `--untracked-files=${u}`])
  const [first, marks, { gitDir: d, toplevel }, refsSig] = await Promise.all([
    run(untracked === 'normal' ? 'normal' : 'all').catch((e) => (/too large/.test(e.message) ? null : Promise.reject(e))),
    gitDirMarks(repo),
    paths(repo),
    refsFingerprint(repo).catch(() => '') // any branch, tag or remote moving changes this
  ])
  // Thousands of new files (a build folder, node_modules not in .gitignore): list a new folder as one
  // line, the way `git status` does, and never send more than STATUS_MAX files (Orca's 1 MiB limit).
  let raw = first
  let st = raw != null ? parseStatus(raw) : null
  if (!st || (st.files.length > STATUS_MAX && untracked !== 'normal')) {
    raw = await run('normal')
    st = parseStatus(raw)
  }
  const total = st.files.length
  if (total > STATUS_MAX) {
    st.files.sort((a, b) => (a.conflict ? -2 : a.untracked ? 1 : 0) - (b.conflict ? -2 : b.untracked ? 1 : 0))
    st.files = st.files.slice(0, STATUS_MAX)
  }
  st.filesTotal = total
  const stashCount = +(raw.match(/(?:^|\0)# stash (\d+)/)?.[1] || 0)
  const state = stateOf(marks)
  const bisect = marks.has('BISECT_LOG')
  const sides = state ? await stateSides(repo, d, state, st.branch).catch(() => null) : null
  return { ...st, state, stashCount, toplevel: toLocator(toplevel), bisect, refsSig, sides }
}

async function diff(repo, { file, staged, untracked, context = 3 }) {
  const f = String(file)
  if (untracked) {
    const out = await git(repo, ['diff', '--no-color', '--no-index', '--', devNull(), f], {
      okCodes: [0, 1]
    })
    return trunc(out)
  }
  const args = ['diff', '--no-color', `-U${+context || 3}`]
  if (staged) args.push('--cached')
  args.push('--', f)
  return trunc(await git(repo, args))
}
// An image file at a revision ('' = the working tree, ':' = the index, else a commit-ish), as a data URL
// for the diff preview. Only common image types, at most 3 MB (it travels as base64).
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', svg: 'image/svg+xml' }
async function fileImage(repo, { ref = '', file }) {
  const f = String(file || '')
  const type = IMAGE_TYPES[f.split('.').pop().toLowerCase()]
  if (!type) throw new GitError('not an image')
  let buf
  if (ref === '') {
    buf = await fsx.read(await workPath(repo, f))
  } else {
    const r = String(ref)
    if (r.startsWith('-')) throw new GitError('bad revision')
    buf = await git(repo, ['show', r === ':' ? `:${f}` : `${r}:${f}`], { raw: true })
  }
  if (buf.length > 3 * 1024 * 1024) throw new GitError('Image is larger than 3 MB: open it in the editor to view')
  return { src: `data:${type};base64,${buf.toString('base64')}`, size: buf.length }
}
const devNull = () => (process.platform === 'win32' ? 'NUL' : '/dev/null')

// ---------- log ----------

const SEP = '\x1f'
const REC = '\x1e'

// ---------- shared cache: worktrees of one repository share history ----------
// Every worktree of a repository has the same commits and refs, so their log and commit details
// are cached once per repository (its common git dir). A cheap fingerprint of all refs tells when
// the cache is stale; only "which commit is HEAD" differs per worktree and is applied afterwards.
const commonDirs = new Map()
async function commonDir(repo) {
  const k = hostKey(norm(repo))
  if (!commonDirs.has(k)) {
    const d = (await git(repo, ['rev-parse', '--git-common-dir'])).trim()
    commonDirs.set(k, norm(hpath().resolve(repo, d)))
  }
  return commonDirs.get(k)
}
const refusalCtx = new AsyncLocalStorage()
const mutationDeadlineCtx = new AsyncLocalStorage()
const isMutatingMethod = (method) => {
  const m = String(method || 'GET').toUpperCase()
  return m !== 'GET' && m !== 'HEAD'
}
function isMutatingCli(args) {
  if (!Array.isArray(args) || !args.length) return false
  if (args[0] === 'api') {
    let hasBody = false
    for (let i = 1; i < args.length; i++) {
      const a = args[i]
      if ((a === '-X' || a === '--method') && i + 1 < args.length) return isMutatingMethod(args[i + 1])
      if (/^--method=/i.test(a)) return isMutatingMethod(a.slice(9))
      if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field' || a === '--input') hasBody = true
    }
    return hasBody
  }
  return (args[0] === 'pr' || args[0] === 'mr') && ['review', 'merge', 'create', 'comment', 'approve'].includes(args[1])
}
function checkMutationDeadline() {
  const check = mutationDeadlineCtx.getStore()
  if (check) check()
}
function markRefused() {
  for (let cur = refusalCtx.getStore(); cur; cur = cur.parent) cur.refused = true
}
function trackRefusal(entry, fn) {
  return refusalCtx.run(
    {
      parent: refusalCtx.getStore() || null,
      set refused(v) {
        if (v) entry.refused = true
      }
    },
    fn
  )
}

/** Share an answer for a moment: one refresh asks the same question several times. */
const shortMemo = new Map()
function cached(map, key, ms, fn) {
  key = hostKey(key) // the same path on two machines is two repositories
  const bg = budget.isBackground()
  const hit = map.get(key)
  if (hit && now() - hit.at < ms && (bg || !hit.bg || (hit.settled && !hit.refused))) return hit.p
  const entry = { at: now(), p: null, bg, settled: false, refused: false }
  const p = trackRefusal(entry, () => Promise.resolve().then(fn))
  entry.p = p
  map.set(key, entry)
  p.then(
    () => {
      entry.settled = true
      if (entry.refused && map.get(key)?.p === p) map.delete(key)
    },
    () => {
      if (map.get(key)?.p === p) map.delete(key)
    }
  )
  if (map.size > 200) map.delete(map.keys().next().value)
  return p
}
const memo = (key, ms, fn) => cached(shortMemo, key, ms, fn)
function refsFingerprint(repo) {
  return memo('fp|' + repo, 300, async () => {
    const raw = await git(repo, ['for-each-ref', '--format=%(objectname) %(refname)'])
    return createHash('sha1').update(raw).digest('hex')
  })
}
/** HEAD's commit and branch (null when detached or before the first commit), in one git call. */
function headInfo(repo) {
  return memo('head|' + repo, 300, async () => {
    const out = await git(repo, ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD', '--'], { okCodes: [0] }).catch(() => '') // no commits yet: nothing
    const [oid, name] = out.trim().split(/\s+/)
    return { oid: /^[0-9a-f]{40}$/.test(oid || '') ? oid : null, branch: name && name !== 'HEAD' ? name : null }
  })
}
const logCache = new Map() // key -> { sig, commits }
const showCache = new Map() // common|hash -> details (commits never change)
function remember(map, key, value, max) {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) map.delete(map.keys().next().value)
  return value
}

/** Move the "HEAD" decoration onto this worktree's HEAD commit. */
async function applyHead(repo, commits) {
  const { oid: head, branch } = await headInfo(repo).catch(() => ({ oid: null, branch: null }))
  return commits.map((c) => {
    let refs = c.refs.filter((r) => r !== 'HEAD').map((r) => (r.startsWith('HEAD -> ') ? r.slice(8) : r))
    if (c.hash === head) {
      if (branch) refs = [`HEAD -> ${branch}`, ...refs.filter((r) => r !== branch)]
      else refs = ['HEAD', ...refs]
    }
    return refs === c.refs ? c : { ...c, refs }
  })
}

async function log(repo, opts = {}) {
  // Search results and single-file history are not shared; the plain graph is.
  const shareable = !opts.search && !opts.file
  if (!shareable) return logUncached(repo, opts)
  const [common, sig] = await Promise.all([commonDir(repo), refsFingerprint(repo)])
  // The current-branch view depends on this worktree's HEAD; the all-branches view does not.
  const headKey = opts.all ? '' : (await headInfo(repo)).oid || ''
  const key = hostKey(JSON.stringify([common, !!opts.all, opts.ref || '', headKey, +opts.limit || 200, +opts.skip || 0]))
  const hit = logCache.get(key)
  let commits
  if (hit && hit.sig === sig) commits = hit.commits
  else commits = remember(logCache, key, { sig, commits: await logUncached(repo, opts) }, 60).commits
  return applyHead(repo, commits)
}

async function logUncached(repo, { all = false, limit = 200, skip = 0, search = '', mode = 'all', ref, file } = {}) {
  const args = [
    'log',
    '--date-order', // newest first across branches: a compact graph, as Git Extensions shows
    `--max-count=${Math.min(+limit || 200, 1000)}`,
    `--skip=${+skip || 0}`,
    `--format=%H${SEP}%P${SEP}%an${SEP}%ae${SEP}%at${SEP}%D${SEP}%s${REC}`
  ]
  const q = String(search || '')
  if (q && (mode === 'all' || !mode)) return searchAll(repo, { all, limit, skip, search: q })
  if (q && mode === 'author') args.push(`--author=${q}`, '-i', '--fixed-strings')
  else if (q && mode === 'content') args.push(`-S${q}`)
  else if (q && mode === 'hash') args.push('--no-walk', req(q, 'hash'))
  else if (q && mode !== 'file') args.push(`--grep=${q}`, '-i', '--fixed-strings')
  if (file) args.push('--follow')
  // Stashes are listed in the Stash tab; in the graph their internal commits are only noise.
  if (all && mode !== 'hash') args.push('--exclude=refs/stash', '--all')
  else if (ref) args.push(req(ref, 'ref'))
  args.push('--')
  if (file) args.push(String(file))
  else if (q && mode === 'file') args.push(`*${q}*`)
  let raw
  try {
    raw = await git(repo, args)
  } catch (e) {
    if (/does not have any commits|bad default revision|unknown revision/.test(e.message)) return []
    throw e
  }
  return raw
    .split(REC)
    .map((r) => r.replace(/^\n/, ''))
    .filter(Boolean)
    .map((r) => {
      const [hash, parents, author, email, time, refs, subject] = r.split(SEP)
      return {
        hash,
        parents: parents ? parents.split(' ') : [],
        author,
        email,
        time: +time,
        refs: refs ? refs.split(', ') : [],
        subject
      }
    })
}

/**
 * Search everything at once: message (title and description), author (name or email), changed file
 * paths, commit hash and branch/tag names. Each kind runs in parallel; the union is listed newest
 * first. Every commit says what matched (`match`) and, for files and refs, which one (`matchFile`,
 * `matchRef`), so the panel can show why a row is there. Short searches (under 3 characters) match
 * whole words only and skip file and branch names, where they would match almost everything.
 */
async function searchAll(repo, { all = false, limit = 200, skip = 0, search = '' } = {}) {
  const q = String(search || '').trim()
  if (!q) return []
  const short = q.length < 3
  const esc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(short ? `(^|[^\\p{L}\\p{N}_])${esc}($|[^\\p{L}\\p{N}_])` : esc, 'iu')
  const want = Math.min(+limit || 200, 1000) + (+skip || 0)
  const scope = all ? ['--exclude=refs/stash', '--all'] : []
  const RS = '\x1e'
  const US = '\x1f'
  const scan = (extra, format, tail = []) =>
    git(repo, ['log', '--date-order', `--max-count=${short ? want * 4 : want}`, `--format=${format}`, ...extra, ...scope, '--', ...tail]).catch(() => '')
  const glob = q.replace(/[*?[\]\\]/g, '\\$&') // the search text, literal, inside a pathspec pattern
  // Files: a "*text*" pattern makes git diff every commit (seconds on a big history). Matching the
  // files that exist now and asking for their exact paths is ~10x faster; the pattern is kept for
  // small histories, where it also finds deleted files.
  const fileScan = async () => {
    if (short) return ''
    const lower = q.toLowerCase()
    const now = (await git(repo, ['ls-files', '-z']).catch(() => '')).split('\0').filter((f) => f && f.toLowerCase().includes(lower))
    if (now.length && now.length <= 60) return scan(['--name-only'], `${RS}%H${US}%at`, now.map((f) => `:(literal)${f}`))
    const count = +(await git(repo, ['rev-list', '--count', ...(all ? ['--all'] : ['HEAD'])]).catch(() => '0')) || 0
    return count <= 5000 ? scan(['--name-only'], `${RS}%H${US}%at`, [`:(icase)*${glob}*`]) : ''
  }
  const [msgRaw, authRaw, fileRaw, hash, refs] = await Promise.all([
    scan(['--grep', q, '-i', '--fixed-strings'], `%H${US}%at${US}%s${US}%b${RS}`),
    scan(['--author', q, '-i', '--fixed-strings'], `%H${US}%at${US}%an${US}%ae${RS}`),
    fileScan(),
    /^[0-9a-f]{4,40}$/i.test(q)
      ? git(repo, ['rev-parse', '--verify', '-q', `${q}^{commit}`], { okCodes: [0, 1] })
          .then((h) => (h.trim() ? git(repo, ['log', '-1', `--format=%H${US}%at`, h.trim()]).then((o) => [o.trim().split(US)]) : []))
          .catch(() => [])
      : [],
    git(repo, ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads', 'refs/remotes', 'refs/tags'])
      .then((out) => out.split('\n').filter(Boolean).map((l) => l.split(' ')).filter(([, n]) => (short ? n.split(/[/_.-]/).some((p) => p.toLowerCase() === q.toLowerCase()) : n.toLowerCase().includes(q.toLowerCase()))))
      .catch(() => [])
  ])
  const hits = new Map() // hash -> { at, match:Set, file, ref }
  const add = (h, at, kind, extra = {}) => {
    if (!/^[0-9a-f]{40}$/.test(h || '')) return
    const e = hits.get(h) || { at: +at || 0, match: new Set() }
    e.match.add(kind)
    if (at) e.at = +at
    Object.assign(e, Object.fromEntries(Object.entries(extra).filter(([k]) => !e[k])))
    hits.set(h, e)
  }
  for (const rec of msgRaw.split(RS)) {
    const [h, at, subject = '', body = ''] = rec.replace(/^\n/, '').split(US)
    if (re.test(subject)) add(h, at, 'message')
    else if (re.test(body)) add(h, at, 'body')
  }
  for (const rec of authRaw.split(RS)) {
    const [h, at, name = '', mail = ''] = rec.replace(/^\n/, '').split(US)
    if (re.test(name) || re.test(mail)) add(h, at, 'author')
  }
  for (const rec of fileRaw.split(RS)) {
    const lines = rec.split('\n').filter(Boolean)
    if (!lines.length) continue
    const [h, at] = lines[0].split(US)
    const file = lines.slice(1).find((f) => f.toLowerCase().includes(q.toLowerCase())) || lines[1]
    add(h, at, 'file', { file })
  }
  for (const [h, at] of hash) add(h, at, 'hash')
  if (refs.length) {
    const byTip = new Map()
    for (const [h, n] of refs) if (!byTip.has(h)) byTip.set(h, n)
    const times = await git(repo, ['log', '--no-walk=unsorted', '--stdin', `--format=%H${US}%at`], { input: [...byTip.keys()].join('\n') + '\n' }).catch(() => '')
    for (const l of times.split('\n').filter(Boolean)) {
      const [h, at] = l.split(US)
      add(h, at, 'ref', { ref: byTip.get(h) })
    }
  }
  const ordered = [...hits.entries()].sort((a, b) => b[1].at - a[1].at).slice(+skip || 0, want)
  if (!ordered.length) return []
  const raw = await git(repo, ['log', '--no-walk=unsorted', '--stdin', `--format=%H${SEP}%P${SEP}%an${SEP}%ae${SEP}%at${SEP}%D${SEP}%s${REC}`], { input: ordered.map(([h]) => h).join('\n') + '\n' })
  return raw
    .split(REC)
    .map((r) => r.replace(/^\n/, ''))
    .filter(Boolean)
    .map((r) => {
      const [hash2, parents, author, email, time, refs2, subject] = r.split(SEP)
      const e = hits.get(hash2) || { match: new Set() }
      return { hash: hash2, parents: parents ? parents.split(' ') : [], author, email, time: +time, refs: refs2 ? refs2.split(', ') : [], subject, match: [...e.match], matchFile: e.file, matchRef: e.ref }
    })
}

async function commitShow(repo, args) {
  const key = hostKey((await commonDir(repo)) + '|' + req(args.hash, 'hash'))
  const hit = showCache.get(key)
  if (hit && /^[0-9a-f]{40}$/.test(args.hash)) {
    // refs move; read the current ones (cheap) instead of trusting the cache
    const refs = (await git(repo, ['log', '-1', '--format=%D', hit.hash])).trim()
    return { ...hit, refs: refs ? refs.split(', ') : [] }
  }
  const out = await commitShowUncached(repo, args)
  if (!/^[0-9a-f]{40}$/.test(args.hash)) return out
  remember(showCache, key, out, 400)
  return out
}

/** `--name-status -z`: STATUS\0path\0 (or STATUS\0old\0new\0 for renames and copies). */
function parseNameStatus(raw) {
  const ns = raw.split('\0').filter((x) => x !== '')
  const out = []
  for (let i = 0; i < ns.length; ) {
    const st = ns[i++]
    if (st[0] === 'R' || st[0] === 'C') out.push({ status: st[0], orig: ns[i++], path: ns[i++] })
    else out.push({ status: st[0], path: ns[i++] })
  }
  return out
}

async function commitShowUncached(repo, { hash }) {
  const h = req(hash, 'hash')
  const meta = await git(repo, [
    'show',
    '-s',
    `--format=%H${SEP}%P${SEP}%an${SEP}%ae${SEP}%at${SEP}%cn${SEP}%ct${SEP}%D${SEP}%B`,
    h
  ])
  const [full, parents, author, email, atime, committer, ctime, refs, body] = meta.split(SEP)
  // A merge commit has no single diff; like Git Extensions, show it against its first parent.
  const parentList = parents ? parents.split(' ') : []
  const target = parentList.length > 1 ? [parentList[0], h] : ['--root', h]
  const [numstat, nameStatus] = await Promise.all([
    git(repo, ['diff-tree', '--no-commit-id', '-r', '-M', '--numstat', '-z', ...target]),
    git(repo, ['diff-tree', '--no-commit-id', '-r', '-M', '--name-status', '-z', ...target])
  ])
  const filesOut = parseNameStatus(nameStatus)
  // numstat -z: "add\tdel\tpath\0" or "add\tdel\t\0old\0new\0"
  const nm = numstat.split('\0')
  const stats = {}
  for (let i = 0; i < nm.length; i++) {
    const m = nm[i].match(/^(\S+)\t(\S+)\t(.*)$/)
    if (!m) continue
    let p = m[3]
    if (!p) {
      i++
      p = nm[++i]
    }
    stats[p] = { add: m[1], del: m[2] }
  }
  for (const f of filesOut) Object.assign(f, stats[f.path] || {})
  return {
    hash: full,
    parents: parents ? parents.split(' ') : [],
    author,
    email,
    time: +atime,
    committer,
    ctime: +ctime,
    refs: refs ? refs.split(', ') : [],
    message: body.trim(),
    files: filesOut
  }
}

async function commitFileDiff(repo, { hash, file }) {
  const h = req(hash, 'hash')
  const out = await git(repo, [
    'show',
    '--no-color',
    '--format=',
    '-M',
    '--diff-merges=first-parent', // merges: the diff against the first parent
    h,
    '--',
    String(file)
  ])
  return trunc(out)
}

// ---------- branches & tags ----------

const refsCache = new Map() // repo -> { sig, value }
async function refs(repo) {
  const [sig, head] = await Promise.all([refsFingerprint(repo), headInfo(repo)])
  const key = sig + '|' + (head.branch || head.oid)
  const hit = refsCache.get(hostKey(repo))
  if (hit && hit.key === key) return hit.value
  const value = await refsUncached(repo)
  remember(refsCache, hostKey(repo), { key, value }, 30)
  return value
}

async function refsUncached(repo) {
  const fmt = [
    '%(refname)',
    '%(refname:short)',
    '%(objectname:short)',
    '%(upstream:short)',
    '%(upstream:track,nobracket)',
    '%(HEAD)',
    '%(committerdate:unix)',
    '%(subject)'
  ].join(SEP)
  const raw = await git(repo, [
    'for-each-ref',
    `--format=${fmt}`,
    '--sort=-committerdate',
    'refs/heads',
    'refs/remotes',
    'refs/tags'
  ])
  const local = []
  const remote = []
  const tags = []
  for (const line of raw.split('\n')) {
    if (!line) continue
    const [full, name, hash, upstream, track, head, date, subject] = line.split(SEP)
    const item = { name, hash, date: +date, subject }
    if (full.startsWith('refs/heads/')) {
      const ahead = +(track.match(/ahead (\d+)/)?.[1] || 0)
      const behind = +(track.match(/behind (\d+)/)?.[1] || 0)
      local.push({ ...item, upstream, ahead, behind, gone: track === 'gone', current: head === '*' })
    } else if (full.startsWith('refs/remotes/')) {
      if (full.endsWith('/HEAD')) continue
      remote.push(item)
    } else tags.push(item)
  }
  return { local, remote, tags }
}

async function push(repo, { force = false, tags = false, remote, branch, hash } = {}) {
  const st = parseStatus(await git(repo, ['status', '--porcelain=v2', '--branch', '-z']))
  const b = branch ? req(branch, 'branch') : st.branch
  if (!b) throw new GitError('HEAD is detached; check out a branch to push')
  if (remote) req(remote, 'remote')
  const args = ['push']
  if (force) args.push('--force-with-lease')
  if (tags) args.push('--follow-tags')
  if (hash) {
    // push only up to this commit: <hash>:refs/heads/<branch> on the branch's remote
    if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new GitError('bad commit')
    const up = st.branch === b && st.upstream ? st.upstream.split('/')[0] : null
    const r = await defaultRemote(repo, remote || up)
    if (!r) throw new GitError('this repository has no remote; add one in Settings → Remotes')
    args.push(r, `${hash}:refs/heads/${b}`)
    return git(repo, args, net)
  }
  if (!st.upstream || branch) {
    const r = await defaultRemote(repo, remote)
    if (!r) throw new GitError('this repository has no remote; add one in Settings → Remotes')
    args.push('-u', r, b)
  }
  return git(repo, args, net)
}

// ---------- worktrees ----------

async function worktrees(repo) {
  const raw = await git(repo, ['worktree', 'list', '--porcelain'])
  const list = []
  let cur = null
  for (const line of raw.split('\n')) {
    if (!line) {
      if (cur) list.push(cur)
      cur = null
      continue
    }
    const sp = line.indexOf(' ')
    const key = sp < 0 ? line : line.slice(0, sp)
    const val = sp < 0 ? '' : line.slice(sp + 1)
    if (key === 'worktree') cur = { path: val, branch: null, head: null }
    else if (!cur) continue
    else if (key === 'HEAD') cur.head = val
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '')
    else if (key === 'detached') cur.detached = true
    else if (key === 'bare') cur.bare = true
    else if (key === 'locked') cur.locked = val || true
    else if (key === 'prunable') cur.prunable = val || true
  }
  if (cur) list.push(cur)
  const top = norm((await paths(repo)).toplevel)
  list.forEach((w, i) => {
    w.main = i === 0
    w.current = norm(w.path) === top
  })
  return list
}

async function worktreeAdd(repo, { path: p, branch, newBranch, base, detach }) {
  const target = req(p, 'path')
  const args = ['worktree', 'add']
  if (detach) args.push('--detach')
  if (newBranch) args.push('-b', req(newBranch, 'branch name'))
  args.push(hpath().resolve(repo, target))
  if (newBranch && base) args.push(req(base, 'base'))
  else if (branch) args.push(req(branch, 'branch'))
  return git(repo, args, net)
}

// ---------- config ----------

async function configList(repo, { scope }) {
  const s = scope === 'global' ? '--global' : '--local'
  const raw = await git(scope === 'global' ? undefined : repo, ['config', s, '--list', '-z'], {
    okCodes: [0, 1] // exit 1 when the global file does not exist yet
  })
  return raw
    .split('\0')
    .filter(Boolean)
    .map((e) => {
      const nl = e.indexOf('\n')
      return nl < 0 ? { key: e, value: '' } : { key: e.slice(0, nl), value: e.slice(nl + 1) }
    })
}

const CONFIG_KEY = /^[a-z0-9][a-z0-9-]*(\.[^\s=]+)*\.[a-z][a-z0-9-]*$/i

async function configSet(repo, { scope, key, value }) {
  const k = req(key, 'key')
  if (!CONFIG_KEY.test(k)) throw new GitError(`"${k}" is not a valid config key`)
  const s = scope === 'global' ? '--global' : '--local'
  return git(scope === 'global' ? undefined : repo, ['config', s, k, String(value ?? '')])
}

async function configUnset(repo, { scope, key }) {
  const k = req(key, 'key')
  const s = scope === 'global' ? '--global' : '--local'
  return git(scope === 'global' ? undefined : repo, ['config', s, '--unset-all', k], {
    okCodes: [0, 5]
  })
}

// ---------- stash ----------

async function stashList(repo) {
  const raw = await git(repo, ['stash', 'list', `--format=%gd${SEP}%H${SEP}%ct${SEP}%gs`])
  return raw
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [ref, hash, time, subject] = l.split(SEP)
      return { ref, hash, time: +time, subject }
    })
}
const stashRef = (r) => {
  if (!/^stash@\{\d+\}$/.test(String(r))) throw new GitError('invalid stash ref')
  return r
}

// ---------- helpers for external CLIs ----------

/** Run any program; resolves { code, stdout, stderr }. `shell` is needed for .cmd shims on Windows. */
// Tests start a stand-in for gh and glab instead (the name shown to people stays gh or glab)
const TOOL_BINS = { gh: process.env.GIT_CONTROL_GH_BIN || 'gh', glab: process.env.GIT_CONTROL_GLAB_BIN || 'glab' }
function runProc(name, args, { cwd, input, timeout = 60_000, shell = false, env } = {}) {
  const bin = TOOL_BINS[name] || name
  // Tools (gh, glab, the AI agents) run on this machine: a repository on a remote host has no folder
  // here, so they start in the temp folder and get what they need from git through their input.
  if (cwd && currentHost()) cwd = os.tmpdir()
  return new Promise((resolve) => {
    // a stand-in written in Node (tests, on any OS) runs with Node
    const child = /\.mjs$/.test(bin) ? spawn(process.execPath, [bin, ...args], { cwd, windowsHide: true, env: env ? { ...BASE_ENV, ...env } : BASE_ENV }) : spawn(bin, args, { cwd, shell, windowsHide: true, env: env ? { ...BASE_ENV, ...env } : BASE_ENV })
    const out = []
    const err = []
    const timer = setTimeout(() => {
      err.push(Buffer.from(`\n${name} timed out after ${Math.round(timeout / 1000)} s`))
      child.kill()
    }, timeout)
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    child.on('error', (e) => resolve({ code: -1, stdout: '', stderr: e.message }))
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? '')
  })
}

// ---------- full-tab graph ----------

// Orca names a tab after its file: "Git.control" reads as the tool's name (the .control extension opens
// Git Control). The extension stays lowercase: Orca's phone app matches it case-sensitively.
const TAB_FILE = 'Git.control'
const OLD_TAB_FILES = ['.orca-git-graph.gitgraph', 'Git.Control']

/**
 * Keep Git Control tab files (this one and the "untitled.gitgraph" the + menu creates) out of
 * `git status` in every worktree of the repo, through .git/info/exclude: never committed or shared.
 */
async function ignoreGraphFiles(repo) {
  const common = await commonDir(repo)
  const P = hpath()
  const exclude = P.join(common, 'info', 'exclude')
  const cur = await fsx.read(exclude, 'utf8').catch(() => '')
  const lines = cur.split(/\r?\n/)
  const add = ['*.gitgraph', TAB_FILE].filter((x) => !lines.includes(x))
  if (add.length) await fsx.mkdirp(P.dirname(exclude))
  if (add.length) await fsx.write(exclude, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + (lines.includes('*.gitgraph') ? '' : '# Git Control tabs\n') + add.join('\n') + '\n')
}

/**
 * Write the tab's marker file (ignored by git) and open it as an Orca editor tab. With `focus: false`
 * the tab opens in its worktree in the background, without changing what the person is looking at.
 */
async function openGraphTab(repo, { focus = true } = {}) {
  const P = hpath()
  // a folder that is not a repository but holds some (ABC with A, B and C inside): the tab lives in
  // the folder, and Git Control shows the repositories inside it
  let top
  try {
    top = (await paths(repo)).toplevel
  } catch (e) {
    if (currentHost() || !(await reposInside(repo)).children.length) throw e
    top = path.resolve(repo)
  }
  const file = P.join(top, TAB_FILE)
  if (await fsx.exists(P.join(top, '.git'))) await ignoreGraphFiles(top) // ignored before the file exists, so it never shows as a change
  // tab files of earlier versions; removed first, since on Windows and macOS "Git.Control" and
  // "Git.control" are one file and writing would keep the old spelling
  const names = await fsx.readdir(top).catch(() => [])
  for (const old of OLD_TAB_FILES) if (names.includes(old)) await fsx.rm(P.join(top, old)).catch(() => {})
  // the tab reads which repository it shows from its file: a locator for one on a remote host
  await fsx.write(file, JSON.stringify({ repo: toLocator(top) }) + '\n')
  await openInOrca(file, top, { focus, what: 'the tab' })
  return { opened: true }
}

/**
 * Open a file of a worktree as an Orca editor tab. On this machine through Orca's CLI (it can open in the
 * background); on a remote host through the host API, by the workspace Orca knows that folder as.
 */
async function openInOrca(file, top, { focus = true, what = 'the file' } = {}) {
  const host = currentHost()
  if (host) {
    if (!ORCA?.host.has('editor.open')) throw new GitError(`This Orca version cannot open ${what} on a remote host; update Orca`)
    const P = path.posix
    const inside = (w) => file === w.dir || file.startsWith(w.dir.replace(/\/+$/, '') + '/')
    const ws = (await listWorkspaces(ORCA))
      .map((w) => ({ ...w, ...parseLocator(w.path) }))
      .map((w) => ({ ...w, dir: w.path }))
      .filter((w) => w.host === host && inside(w))
      .sort((a, b) => b.dir.length - a.dir.length)[0]
    if (!ws) throw new GitError(`Orca has no workspace for ${top} on this host: add the folder in Orca to open ${what} there`)
    await ORCA.host.call('editor.open', { workspaceId: ws.id, path: P.relative(ws.dir, file) })
    return
  }
  const r = await runProc(ORCA_BIN, ['file', 'open', file, '--worktree', `path:${path.resolve(top)}`, ...(focus ? ['--focus'] : []), '--json'], {
    timeout: 15_000
  })
  let res = null
  try {
    res = JSON.parse(r.stdout)
  } catch {}
  if (!res?.ok) throw new GitError(res?.error?.message || r.stderr.trim() || `Orca could not open ${what}`)
}

// ---------- AI ----------

const AI = {
  claude: { bin: 'claude', args: ['-p', '--output-format', 'text'], shell: false, name: 'Claude Code' },
  codex: { bin: 'codex', args: ['exec', '--skip-git-repo-check', '-'], shell: process.platform === 'win32', name: 'Codex' }
}

async function aiCommitMessage(repo, agent, { instructions = '', scope: want = 'auto' } = {}) {
  const a = AI[agent] || AI.claude
  let diff = want === 'all' ? '' : await git(repo, ['diff', '--cached', '--no-color', '-U2'])
  let scope = 'staged changes'
  if (want === 'staged' && !diff.trim()) throw new GitError('Nothing is staged')
  if (!diff.trim()) {
    diff = await git(repo, ['diff', 'HEAD', '--no-color', '-U2'], { okCodes: [0, 128] })
    scope = 'all uncommitted changes'
  }
  if (!diff.trim()) throw new GitError('There are no changes to describe')
  const recent = await git(repo, ['log', '-8', '--format=%s'], { okCodes: [0, 128] }).catch(() => '')
  const prompt = [
    `Write a git commit message for the ${scope} below.`,
    'Rules: one subject line under 72 characters in the imperative mood; if the change is not trivial,',
    'add a blank line and a short body of bullet points. Match the style of the recent commits when there are any.',
    'Output ONLY the commit message: no quotes, no code fences, no explanations.',
    String(instructions).trim() ? `Extra instructions from the user: ${String(instructions).trim()}` : '',
    recent.trim() ? `\nRecent commits:\n${recent.trim()}` : '',
    `\nDiff:\n${diff.length > 60_000 ? diff.slice(0, 60_000) + '\n… (diff truncated)' : diff}`
  ].join('\n')
  const r = await runProc(a.bin, a.args, { cwd: repo, input: prompt, timeout: 100_000, shell: a.shell })
  if (r.code !== 0) {
    const why = r.code === -1 ? `${a.name} CLI (${a.bin}) was not found on PATH` : r.stderr.trim().split('\n').slice(-3).join('\n')
    throw new GitError(why || `${a.name} failed`)
  }
  return r.stdout
    .trim()
    .replace(/^```[a-z]*\n?|```$/g, '')
    .replace(/^(["'])([\s\S]*)\1$/, '$2') // only a matching pair around the whole message
    .trim()
}

/** Open a terminal in the repo's Orca workspace running the agent with a conflict-resolution prompt. */
async function aiResolve(orca, repo, agent) {
  const a = AI[agent] || AI.claude
  const ws = (await listWorkspaces(orca)).find((w) => isWorkspaceOf(w, repo))
  if (!ws) throw new GitError('This repository is not an Orca workspace, so a terminal cannot be opened for it')
  const state = await repoState(repo)
  const conflicted = (await git(repo, ['diff', '--name-only', '--diff-filter=U'])).trim().split('\n').filter(Boolean)
  const op = state || 'merge'
  const prompt =
    `A git ${op} is in progress in this repository and ${conflicted.length || 'some'} file${conflicted.length === 1 ? ' has' : 's have'} conflicts (run git status to list them). ` +
    'Resolve every conflict by understanding what both sides intended and keeping both changes where possible. ' +
    'Remove all conflict markers, make sure the code still builds, then stage the resolved files with git add. ' +
    `Do not commit and do not run git ${op} --continue or --abort; I will review and continue myself.`
  // The command goes through the terminal's shell: keep only plain characters (no quotes, %, $, \).
  const safe = prompt.replace(/[^\w .,:;()'\/-]/g, ' ')
  const command = a.bin === 'codex' ? `codex "${safe}"` : `claude "${safe}"`
  const { terminalId } = await orca.host.call('terminal.create', {
    workspaceId: ws.id,
    title: `AI ${op} (${a.name})`,
    command
  })
  return { terminalId, agent: a.name }
}

// ---------- merge requests (GitHub pull requests, GitLab merge requests, Bitbucket Cloud pull requests) ----------

const FORGES = ['github', 'gitlab', 'bitbucket']
const forgeName = (kind) => ({ github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket' })[kind] || 'GitLab'

/**
 * Where a remote lives: host (with the port of an http(s) URL), project path (GitLab subgroups
 * included), protocol for the API and the credential lookup, and which service it is. SSH remotes
 * map to the https host without the SSH port.
 */
function parseRemote(url) {
  const s = String(url).trim()
  let m = s.match(/^(https?):\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\/(.+?)(?:\.git)?\/?$/)
  let protocol = 'https'
  let hostname
  let port = ''
  let p
  if (m) [, protocol, hostname, port = '', p] = m
  else {
    m = s.match(/^(?:ssh:\/\/)?[^@/]+@([^:/]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/)
    if (!m) return null
    ;[, hostname, p] = m
    hostname = hostname.replace(/^(ssh|altssh)\.(github\.com|gitlab\.com|bitbucket\.org)$/i, '$2')
  }
  p = p.replace(/^\/+/, '')
  const host = port ? `${hostname}:${port}` : hostname
  const forced = process.env.GITX_API_KIND // tests only
  // Bitbucket Cloud only: a self-hosted Bitbucket (Server / Data Center) has another API
  const kind = FORGES.includes(forced) ? forced : /github/i.test(hostname) ? 'github' : /^bitbucket\.org$/i.test(hostname) ? 'bitbucket' : 'gitlab' // self-hosted GitLab is the common case
  return { host, hostname, path: p, kind, protocol, web: `${protocol}://${host}/${p}` }
}

const toolOk = (cmd, args, env) => runProc(cmd, args, { timeout: 15_000, env }).then((r) => r.code === 0, () => false)
// Tool and sign-in checks are slow (a process each) and rarely change: remember them for a minute.
const toolMemo = new Map()
const slow = (key, fn, ms = 60_000) => cached(toolMemo, key, ms, fn)
// Bitbucket has no CLI like gh / glab: only the saved Git login (an API token or app password) reaches it
const cliFor = (kind) => (kind === 'github' ? 'gh' : kind === 'bitbucket' ? null : 'glab')
/** What to set up for a service, in words: its CLI, or for Bitbucket a token Git keeps. */
const setupName = (kind) => cliFor(kind) || 'a Bitbucket API token'
const installed = (bin) => (bin ? slow('v|' + bin, () => toolOk(bin, ['--version'])) : Promise.resolve(false))
const canInstall = () => (process.platform === 'win32' ? slow('winget', () => toolOk('winget', ['--version'])) : Promise.resolve(false))
const cliSignedInLast = new Map() // kind|host → boolean
const cliSignedIn = (kind, host) => {
  const name = cliFor(kind)
  if (!name) return Promise.resolve(false)
  const h = serviceHost(host)
  const k = `${kind}|${h}`
  return slow(`auth|${kind}|${h}`, async () => {
    if (!(await installed(name))) return false
    const held = budget.holdUntil(h)
    if (held > now()) {
      if (cliSignedInLast.has(k)) return cliSignedInLast.get(k)
      markRefused()
      throw new HoldError(h, held, 'host')
    }
    try {
      const ok = (await forgeCli(h, name, ['auth', 'status', '--hostname', host], { timeout: 15_000 })).code === 0
      cliSignedInLast.set(k, ok)
      return ok
    } catch (e) {
      if (e instanceof HoldError) {
        if (cliSignedInLast.has(k)) return cliSignedInLast.get(k)
        markRefused()
        throw e
      }
      return false
    }
  })
}

async function cliSignedInMemo(kind, host) {
  const name = cliFor(kind)
  if (!name) return false
  const hit = toolMemo.get(hostKey(`auth|${kind}|${serviceHost(host)}`))
  const t = now()
  if (!hit || hit.at > t || t - hit.at >= 60_000 || !hit.settled || hit.refused) return null
  try {
    const val = await hit.p
    return typeof val === 'boolean' ? val : null
  } catch {
    return null
  }
}

/**
 * The service of a remote. A host named neither github nor gitlab is GitHub Enterprise when
 * `git config gitcontrol.provider github` says so or gh is signed in to it; otherwise GitLab.
 */
async function remoteWhere(repo, remote, { localOnly = false } = {}) {
  const where = parseRemote((await git(repo, ['remote', 'get-url', remote])).trim())
  if (!where) return null
  const set = (await git(repo, ['config', '--get', 'gitcontrol.provider'], { okCodes: [0, 1] }).catch(() => '')).trim().toLowerCase()
  if (FORGES.includes(set)) where.kind = set
  else if (!process.env.GITX_API_KIND && !/github|gitlab|bitbucket/i.test(where.hostname)) {
    const sh = serviceHost(where.host)
    if (localOnly) {
      const ghSigned = await cliSignedInMemo('github', where.host)
      if (ghSigned !== null) {
        if (ghSigned) where.kind = 'github'
      } else {
        const storedKind = !cacheOff() ? kindHints.get(`${execKey()}|${sh}`) || null : null
        if (!storedKind) return null
        where.kind = storedKind
      }
    } else {
      const ghSigned = await cliSignedIn('github', where.host)
      if (ghSigned) where.kind = 'github'
      if (!cacheOff()) saveKindHint(execKey(), sh, where.kind)
    }
  }
  return where
}

/** The remote to use: `preferred` when given, else the branch's own, else origin, else the first one. */
async function defaultRemote(repo, preferred) {
  if (preferred) return req(preferred, 'remote')
  const remotes = (await git(repo, ['remote'])).split(/\s+/).filter(Boolean)
  return remotes.includes('origin') ? 'origin' : remotes[0] || null
}

// ---------- the saved Git login (credential helper) as an API token ----------

const credCache = new Map() // protocol://host -> { at, p }
/**
 * The token Git already uses for this host (`git credential fill`, never interactive). Only ever
 * used for API calls to that same host; never logged or sent to the panel.
 */
function gitCredential(where, cwd) {
  const key = hostKey(`${where.protocol}://${where.host}`)
  const hit = credCache.get(key)
  if (hit && now() - hit.at < hit.ttl) return hit.p
  const fill = (dir) =>
    gitOnce(dir, ['-c', 'credential.interactive=never', 'credential', 'fill'], {
      input: `protocol=${where.protocol}\nhost=${where.host}\n\n`,
      timeout: 15_000,
      env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
    }).then(
      (out) => {
        const kv = Object.fromEntries(out.split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
        return kv.password ? { username: kv.username || '', token: kv.password } : null
      },
      () => null
    )
  // A repository on a remote host: the login git uses there (it pushes from there), else this machine's.
  const p = currentHost()
    ? fill(cwd || null).then((c) => c || onHost(null, () => fill(os.homedir())))
    : fill(cwd || os.homedir())
  const entry = { at: now(), p, ttl: 10 * 60_000 }
  credCache.set(key, entry)
  p.then((c) => c || (entry.ttl = 60_000)) // no login: look again in a minute
  return p
}
const hasGitLogin = (where, cwd) => gitCredential(where, cwd).then((c) => !!c, () => false)

function apiBase(where) {
  if (process.env.GITX_API_BASE) return process.env.GITX_API_BASE.replace(/\/+$/, '') // tests only
  if (where.kind === 'github') return where.hostname === 'github.com' ? 'https://api.github.com' : `${where.protocol}://${where.host}/api/v3`
  if (where.kind === 'bitbucket') return 'https://api.bitbucket.org/2.0'
  return `${where.protocol}://${where.host}/api/v4`
}

const authStyle = new Map() // GitLab host → 'pat' | 'bearer': how its token is sent
const serviceHost = (host) => {
  const h = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/:(?:80|443)$/, '')
  return h === 'api.github.com' ? 'github.com' : h === 'api.bitbucket.org' ? 'bitbucket.org' : h
}

function redactCredential(text, cred, authValues = []) {
  let out = String(text ?? '')
  if (!out) return out
  const secrets = new Set()
  if (cred?.token) {
    secrets.add(cred.token)
    const enc = encodeURIComponent(cred.token)
    if (enc !== cred.token) secrets.add(enc)
    if (cred.username) {
      secrets.add(`${cred.username}:${cred.token}`)
      secrets.add(Buffer.from(`${cred.username}:${cred.token}`).toString('base64'))
    }
  }
  for (const val of authValues) {
    if (!val || typeof val !== 'string') continue
    secrets.add(val)
    const sp = val.indexOf(' ')
    if (sp > 0 && val.length - sp > 5) secrets.add(val.slice(sp + 1))
  }
  const sorted = [...secrets].filter((s) => s && s.length >= 4).sort((a, b) => b.length - a.length)
  for (const s of sorted) out = out.split(s).join('[redacted]')
  return out
}

function isValidEtagBody(etagKey, json) {
  if (json == null || typeof json !== 'object') return false
  if (etagKey.startsWith('pipes:') || etagKey.startsWith('github:runs:')) {
    return !Array.isArray(json) && Array.isArray(json.workflow_runs) && json.workflow_runs.every((x) => x && typeof x === 'object' && !Array.isArray(x) && x.id != null)
  }
  if (etagKey.startsWith('github:reviews:')) {
    return Array.isArray(json) && json.every((x) => x && typeof x === 'object' && !Array.isArray(x))
  }
  if (etagKey.startsWith('github:check-runs:')) {
    return !Array.isArray(json) && Array.isArray(json.check_runs) && json.check_runs.every((x) => x && typeof x === 'object' && !Array.isArray(x))
  }
  if (etagKey.startsWith('github:pull:')) {
    return !Array.isArray(json) && typeof json.head?.sha === 'string' && json.head.sha.length > 0
  }
  return false
}

function trimEtagBody(etagKey, json) {
  if (etagKey.startsWith('pipes:') || etagKey.startsWith('github:runs:')) {
    return {
      workflow_runs: json.workflow_runs.map((x) => {
        const o = { id: x.id }
        if (x.name !== undefined) o.name = x.name
        if (x.display_title) o.display_title = x.display_title
        else if (typeof x.head_commit?.message === 'string') o.head_commit = { message: x.head_commit.message.split('\n')[0] }
        if (x.status !== undefined) o.status = x.status
        if (x.conclusion !== undefined) o.conclusion = x.conclusion
        if (x.head_branch !== undefined) o.head_branch = x.head_branch
        if (x.head_sha !== undefined) o.head_sha = x.head_sha
        if (x.event !== undefined) o.event = x.event
        if (typeof x.actor?.login === 'string') o.actor = { login: x.actor.login }
        if (x.run_started_at !== undefined) o.run_started_at = x.run_started_at
        if (x.created_at !== undefined) o.created_at = x.created_at
        if (x.updated_at !== undefined) o.updated_at = x.updated_at
        if (x.html_url !== undefined) o.html_url = x.html_url
        return o
      })
    }
  }
  if (etagKey.startsWith('github:reviews:')) {
    return json.map((r) => {
      const o = {}
      if (typeof r.user?.login === 'string' && r.user.login) o.user = { login: r.user.login }
      if (r.state !== undefined) o.state = r.state
      return o
    })
  }
  if (etagKey.startsWith('github:check-runs:')) {
    return {
      check_runs: json.check_runs.map((c) => {
        const o = {}
        if (c.status !== undefined) o.status = c.status
        if (c.conclusion !== undefined) o.conclusion = c.conclusion
        if (c.completed_at !== undefined) o.completed_at = c.completed_at
        return o
      })
    }
  }
  if (etagKey.startsWith('github:pull:')) {
    return {
      ...(json.number !== undefined ? { number: json.number } : {}),
      head: { sha: json.head.sha }
    }
  }
  return undefined
}

/** Call the GitHub/GitLab REST API with the saved Git login. Resolves the JSON (or text with `raw`). */
async function forgeApi(where, method, apiPath, { body, accept, raw, cwd, total, ctx, etagKey, etagOut, startClearGen } = {}) {
  const hasClearGen = startClearGen !== undefined
  const clearGen = hasClearGen ? startClearGen : cacheClearGen
  if (hasClearGen && cacheClearGen !== clearGen) throw clearedError()
  const mutates = isMutatingMethod(method)
  if (mutates) checkMutationDeadline()
  const host = serviceHost(where.host)
  const scope = where.kind === 'github' && /^\/?search(?:\/|\?|$)/i.test(apiPath) ? 'search' : 'host'
  const hold = budget.activeHold(host, scope)
  if (hold) {
    markRefused()
    throw new HoldError(host, hold.until, hold.scope)
  }
  const cred = ctx?.cred || (await gitCredential(where, cwd))
  if (hasClearGen && cacheClearGen !== clearGen) throw clearedError()
  if (!cred) throw new GitError(`There is no saved Git login for ${where.host}`)
  if (ctx?.exec && ctx?.host && ctx?.who && cacheClearGen === clearGen) recordLoginExec(ctx, clearGen)
  const blockWho = ctx?.who || (!cacheOff() && cred?.token ? fingerprint(cred.token, await getSalt()) : cacheSalt && cred?.token ? fingerprint(cred.token, cacheSalt) : null)
  const blockCtx = blockWho ? { exec: ctx?.exec || execKey(), host, who: blockWho } : null
  const reqEpoch = blockEpoch
  const startBlockCount = blockCtx ? loginBlockCounter(blockCtx) : 0
  const sentAuthValues = []
  const useEtag = !!(etagKey && where.kind === 'github' && method === 'GET' && !raw && !cacheOff() && cache && ctx?.who)
  const ek = useEtag ? cacheKey({ exec: ctx.exec, host: ctx.host, who: ctx.who, kind: 'etag', id: etagKey }) : null
  const etagGen = useEtag ? cache.gen : 0
  const storedEtag = ek ? cache.get(ek)?.value || null : null
  const sentEtag = storedEtag?.etag || null
  const sentBody = storedEtag && 'body' in storedEtag ? storedEtag.body : undefined
  const runOpts = where.kind === 'bitbucket' ? { scope, who: `${execKey()}|${host}`, hourly: BITBUCKET_HOURLY } : { scope }
  const send = (auth, extraHeaders = {}) => {
    for (const v of Object.values(auth || {})) if (typeof v === 'string' && v) sentAuthValues.push(v)
    return budget
      .run(
        host,
        async () => {
          if (hasClearGen && cacheClearGen !== clearGen) throw clearedError()
          if (mutates) checkMutationDeadline()
          if (where.kind === 'bitbucket') {
            const bk = `${execKey()}|${host}`
            bbReqCount.set(bk, (bbReqCount.get(bk) || 0) + 1)
          }
          let res
          try {
            res = await fetch(apiBase(where) + apiPath, {
              method,
              headers: {
                ...auth,
                Accept: accept || (where.kind === 'github' ? 'application/vnd.github+json' : 'application/json'),
                'User-Agent': 'git-control',
                ...extraHeaders,
                ...(body ? { 'Content-Type': 'application/json' } : {})
              },
              body: body ? JSON.stringify(body) : undefined,
              signal: AbortSignal.timeout(60_000)
            })
          } catch (e) {
            throw new GitError(redactCredential(`${where.host} could not be reached: ${e.cause?.message || e.message}`, cred, sentAuthValues))
          }
          // Record any limit already decided by status and headers before waiting on the response body
          let lim = classifyLimit({ kind: where.kind, status: res.status, headers: res.headers, body: '', path: apiPath, now: now() })
          let limitUntil = null
          if (lim) {
            limitUntil = budget.noteLimit(host, lim)
            res.body?.cancel?.().catch(() => {})
            return { status: res.status, ok: res.ok, headers: res.headers, text: '', lim, limitUntil }
          }
          let text
          try {
            text = await res.text()
          } catch (e) {
            throw new GitError(redactCredential(`${where.host} could not be reached: ${e.cause?.message || e.message}`, cred, sentAuthValues))
          }
          if (where.kind === 'github' && res.status === 403) {
            lim = classifyLimit({ kind: where.kind, status: res.status, headers: res.headers, body: text, path: apiPath, now: now() })
            if (lim) limitUntil = budget.noteLimit(host, lim)
          } else if ((res.status >= 200 && res.status < 300) || res.status === 304) {
            budget.noteOk(host, scope)
          }
          return { status: res.status, ok: res.ok, headers: res.headers, text, lim, limitUntil }
        },
        runOpts
      )
      .catch((e) => {
        if (e instanceof HoldError || e instanceof BudgetError) markRefused()
        throw e
      })
  }
  const styleKey = `${where.protocol}://${where.host}`
  const pat = where.kind === 'gitlab' && authStyle.get(styleKey) === 'pat'
  const inmHeader = sentEtag ? { 'If-None-Match': sentEtag } : {}
  let res
  if (where.kind === 'bitbucket') res = await bitbucketSend(send, styleKey, cred, cwd)
  else res = await send(pat ? { 'PRIVATE-TOKEN': cred.token } : { Authorization: `Bearer ${cred.token}` }, inmHeader)
  if (res.status === 401 && where.kind === 'gitlab') {
    if (hasClearGen && cacheClearGen !== clearGen) throw clearedError()
    res = await send(pat ? { Authorization: `Bearer ${cred.token}` } : { 'PRIVATE-TOKEN': cred.token })
    if (res.status !== 401) authStyle.set(styleKey, pat ? 'bearer' : 'pat')
  }
  if (res.status === 304 && ek) {
    if (cacheClearGen !== clearGen) throw clearedError()
    if (blockCtx && loginBlockCounter(blockCtx) !== startBlockCount) {
      const blk = getBlockedInfo(blockCtx)
      throw Object.assign(new GitError(blk?.message || `Sign-in error for ${where.host} (HTTP 401)`), { status: 401 })
    }
    const current = cache.get(ek)?.value || null
    const okSent = current !== null && sentBody !== undefined && isValidEtagBody(etagKey, sentBody)
    if (okSent) {
      const trimmed = trimEtagBody(etagKey, sentBody)
      const exec = ctx?.exec || execKey()
      if (isHostPossiblyBlocked(exec, host)) clearBlock(ctx, reqEpoch)
      if (
        trimmed !== undefined &&
        current.etag === sentEtag &&
        JSON.stringify(current.body) !== JSON.stringify(trimmed) &&
        !stopped &&
        !hostBlocked(ctx) &&
        cacheClearGen === clearGen
      ) {
        if (etagOut && typeof etagOut === 'object') {
          etagOut.pending = { ek, value: { etag: sentEtag, body: trimmed }, gen: etagGen, startBlockCount, startClearGen: clearGen, committed: false }
        } else {
          cache.set(ek, { etag: sentEtag, body: trimmed }, { at: now(), gen: etagGen })
        }
      }
      return trimmed ?? sentBody
    }
    if (current && current.etag === sentEtag) cache.delete(ek)
    res = await send(pat ? { 'PRIVATE-TOKEN': cred.token } : { Authorization: `Bearer ${cred.token}` })
  }
  const text = res.text
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {}
  if (res.lim) {
    markRefused()
    const reset = res.lim.until || res.limitUntil
    throw Object.assign(new GitError(`${where.host} rate limit reached (HTTP ${res.status})${reset ? `; it lifts at ${new Date(reset).toLocaleTimeString()}` : ''}`), { status: res.status, resetAt: reset || null, isLimit: true })
  }
  if (res.status === 401 || res.status === 403) {
    const rawDetail = json?.message || json?.error_description || json?.error?.message || (typeof json?.error === 'string' ? json.error : '') || ''
    const detail = redactCredential(rawDetail, cred, sentAuthValues)
    // Bitbucket: an Atlassian API token works for the API only with the account's email as the user name
    const hint = where.kind === 'bitbucket' ? ' An Atlassian API token works with the API only together with your Atlassian email; if that is not your Git user.email, run: git config --global gitcontrol.bitbucketEmail you@example.com' : ''
    const msg = redactCredential(`The saved Git login for ${where.host} is not allowed to do this (HTTP ${res.status}${detail ? `: ${detail}` : ''}). It may lack the API scope; use the web page instead.${hint}`, cred, sentAuthValues)
    if (res.status === 401) {
      credCache.delete(hostKey(`${where.protocol}://${where.host}`))
      const effCtx = ctx?.who ? ctx : cred?.token ? { exec: execKey(), host, who: fingerprint(cred.token, await getSalt()) } : null
      if (effCtx) blockHost(effCtx, msg)
    }
    throw Object.assign(new GitError(msg), { data: { kind: 'git-login-denied', status: res.status }, status: res.status })
  }
  if (!res.ok) {
    const rawDetail = json ? [json.message, json.error?.message, ...(Array.isArray(json.errors) ? json.errors.map((x) => x.message || x) : json.errors ? [JSON.stringify(json.errors)] : [])].filter(Boolean).join('; ') || JSON.stringify(json) : text.slice(0, 300)
    const detail = redactCredential(rawDetail, cred, sentAuthValues)
    throw Object.assign(new GitError(`${where.host}: ${detail || `HTTP ${res.status}`}`), { status: res.status })
  }
  if (res.status >= 200 && res.status < 300) {
    const blockMoved = Boolean(blockCtx && loginBlockCounter(blockCtx) !== startBlockCount)
    const clearMoved = cacheClearGen !== clearGen
    if (!blockMoved && !clearMoved) {
      const exec = ctx?.exec || execKey()
      if (isHostPossiblyBlocked(exec, host)) {
        const effCtx = ctx?.who ? ctx : cred?.token ? { exec, host, who: fingerprint(cred.token, await getSalt()) } : null
        if (effCtx) clearBlock(effCtx, reqEpoch)
      }
      if (ek && res.status === 200) {
        const etag = res.headers.get('etag')
        const okBody = isValidEtagBody(etagKey, json)
        const storedBody = okBody ? trimEtagBody(etagKey, json) : undefined
        if (etag && okBody && storedBody !== undefined && !stopped && !hostBlocked(ctx) && cacheClearGen === clearGen) {
          if (etagOut && typeof etagOut === 'object') {
            etagOut.pending = { ek, value: { etag, body: storedBody }, gen: etagGen, startBlockCount, startClearGen: clearGen, committed: false }
          } else {
            cache.set(ek, { etag, body: storedBody }, { at: now(), gen: etagGen })
          }
        }
      }
    }
  }
  // total: GitLab's count of everything a list has (X-Total), with the first page
  if (total) return { json, total: +res.headers.get('x-total') || (Array.isArray(json) ? json.length : 0) }
  return raw ? text : json
}

/**
 * Bitbucket Cloud takes the saved Git login as Basic user:token (an app password), as Bearer (an OAuth
 * token, as Git Credential Manager keeps), or, for an Atlassian API token (Git signs in with the
 * Bitbucket user name, the API only with the Atlassian email), as Basic email:token: the email from
 * `git config gitcontrol.bitbucketEmail`, else Git's user.email. The way this host took is
 * remembered, so later requests are one request each.
 */
async function bitbucketSend(send, hostKey, cred, cwd) {
  const basic = (u) => ({ Authorization: `Basic ${Buffer.from(`${u}:${cred.token}`).toString('base64')}` })
  const conf = (k) => gitOnce(cwd || (currentHost() ? null : os.homedir()), ['config', '--get', k], { timeout: 8000, okCodes: [0, 1] }).then((o) => o.trim(), () => '')
  const tried = new Set()
  const known = authStyle.get(hostKey) // 'basic' | 'bearer' | an email
  const attempt = async (key, headers) => {
    if (!key || tried.has(key)) return null
    tried.add(key)
    const res = await send(headers)
    if (res.status !== 401) authStyle.set(hostKey, key)
    return res
  }
  const style = (key) => (key === 'basic' ? cred.username && basic(cred.username) : key === 'bearer' ? { Authorization: `Bearer ${cred.token}` } : key?.includes('@') ? basic(key) : null)
  let res = null
  for (const key of [known, 'basic', 'bearer']) {
    const h = style(key)
    if (!h) continue
    res = (await attempt(key, h)) || res
    if (res && res.status !== 401) return res
  }
  // only when those were refused: the emails, read from Git's config (a process each)
  for (const e of [await conf('gitcontrol.bitbucketEmail'), await conf('user.email')]) {
    if (!e.includes('@') || e === cred.username) continue
    res = (await attempt(e, basic(e))) || res
    if (res && res.status !== 401) return res
  }
  return res
}

/** How to talk to a service: its CLI when signed in, else the saved Git login, else null. */
async function viaFor(where, cwd, prefer) {
  if (prefer !== 'git' && (await cliSignedIn(where.kind, where.host))) return 'cli'
  if (await hasGitLogin(where, cwd)) return 'git'
  return prefer === 'git' && (await cliSignedIn(where.kind, where.host)) ? 'cli' : null
}

/**
 * Title and description filled in the way GitLab does: one commit gives its subject and body;
 * several give the branch name made readable, with the commits listed. Draft for draft/ or wip/
 * branches, "Closes #12" for a branch named after an issue, and the repo's default merge
 * request / pull request template added when it has one.
 */
async function mrDefaults(repo, branch, commits, kind, { targetRef, where } = {}) {
  const draft = /^(draft|wip)[/_-]/i.test(branch)
  const issue = branch.replace(/^[^/]+\//, '').match(/^(\d+)[-_]/)?.[1]
  const readable = branch.replace(/^(draft|wip)[/_-]/i, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase())
  // As GitLab/GitHub do: one commit gives its subject and body; several give the branch name.
  const title = commits.length === 1 ? commits[0].subject : readable
  const parts = []
  if (commits.length === 1) parts.push(commits[0].body || `- ${commits[0].subject}`)
  else if (commits.length) parts.push(commits.map((c) => `- ${c.subject}`).join('\n'))
  if (issue) parts.push(`Closes #${issue}`)
  const template = await mrTemplate(repo, kind, { targetRef, where }).catch(() => '')
  if (template) parts.push(template)
  return { title, body: parts.join('\n\n'), draft }
}

/**
 * The description template the service would use: the project's own default (GitLab setting), else
 * the Default template file on the target branch (as the service reads it), else in the working tree.
 */
async function mrTemplate(repo, kind, { targetRef, where } = {}) {
  if (kind === 'bitbucket') return '' // Bitbucket keeps its default description in the repository settings, not in a file
  if (kind === 'gitlab' && where) {
    const via = await viaFor(where, repo).catch(() => null)
    if (via) {
      const proj = await forgeCall(where, via, 'GET', `/projects/${projectPath(where.path)}`, null, repo).catch(() => null)
      if (proj?.merge_requests_template?.trim()) return proj.merge_requests_template.trim()
    }
  }
  const dirs = kind === 'github' ? ['.github', '', 'docs'] : ['.gitlab/merge_request_templates']
  const want = kind === 'github' ? /^pull_request_template\.md$/i : /^default\.md$/i
  const readFrom = async (ref) => {
    for (const d of dirs) {
      const names = (await git(repo, ['ls-tree', '--name-only', `${ref}:${d}`], { okCodes: [0, 128] }).catch(() => '')).split('\n').filter(Boolean)
      const hit = names.find((n) => want.test(n))
      if (hit) return (await git(repo, ['show', `${ref}:${d ? d + '/' : ''}${hit}`]).catch(() => '')).trim()
    }
    return ''
  }
  if (targetRef) {
    const t = await readFrom(targetRef)
    if (t) return t
  }
  const top = (await paths(repo).catch(() => ({ toplevel: '' }))).toplevel
  for (const d of dirs) {
    if (!top) break
    const dir = hpath().join(top, d)
    const hit = (await fsx.readdir(dir).catch(() => [])).find((n) => want.test(n))
    if (hit) return (await fsx.read(hpath().join(dir, hit), 'utf8')).trim()
  }
  return ''
}

const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Where a branch is published: Git's own push destination (`@{push}`), so the dialog pushes where a
 * plain `git push` would. The upstream is only what the branch pulls from: `git switch -c feature
 * origin/main` tracks main as its base, and pushing there would put the work straight into main.
 * - Git names a destination (the usual same-named upstream, any upstream with push.default=upstream,
 *   a push mapping): that one, by its name on the remote, not by the name of its copy here.
 * - Git names none (another upstream name with the default push.default, no upstream): the branch's
 *   own name, on the push remote, else the upstream's, else the default remote.
 * - Another name than the branch's is taken only when the remote's default branch is known and is not it.
 * `tracking` is the local copy of that remote branch ('' when there is none yet). `setUpstream`: a plain
 * `git push` would not go to this same place, so the push sets the upstream and the panel's Push works after it.
 */
async function publishedAt(repo, branch) {
  const format = ['refname', 'upstream', 'upstream:remotename', 'upstream:remoteref', 'push', 'push:remotename', 'push:remoteref'].map((f) => `%(${f})`).join('%09')
  const rows = (await git(repo, ['for-each-ref', `--format=${format}`, `refs/heads/${branch}`])).split('\n')
  const [, up = '', upRemote = '', upRef = '', push = '', pushRemote = '', pushRef = ''] = rows.map((r) => r.split('\t')).find((r) => r[0] === `refs/heads/${branch}`) || []
  // a remote Git names may not exist here (remote.pushDefault from the person's own settings)
  const remotes = (await git(repo, ['remote'])).split(/\s+/).filter(Boolean)
  const onRemote = remotes.includes(upRemote) && upRef.startsWith('refs/heads/')
  const pushTo = remotes.includes(pushRemote) ? pushRemote : ''
  const remote = pushTo || (onRemote ? upRemote : remotes.includes('origin') ? 'origin' : remotes[0] || null)
  if (!remote) return { remote: null, name: branch, tracking: '', setUpstream: true, defaultBranch: null }
  const defaultBranch = await defaultBranchOf(repo, remote)
  const under = `refs/remotes/${remote}/`
  let name = branch
  let ref = '' // the local copy of the destination, where Git names it
  let agreed = false // a plain `git push` goes to this same place
  // (Git leaves the push remote's name empty when nothing sets it: the copy here says which remote it is)
  if (pushRef.startsWith('refs/heads/') && (pushTo || push.startsWith(under))) (name = pushRef.slice(11)), (ref = push), (agreed = true)
  else if (push && onRemote && push === up && remote === upRemote) (name = upRef.slice(11)), (ref = push), (agreed = true)
  else if (push.startsWith(under)) (ref = push), (agreed = true) // push.default current or matching: under its own name
  else if (!push && pushTo && pushTo !== upRemote) agreed = true // a separate push remote: under its own name there
  if (name !== branch && (!defaultBranch || name === defaultBranch)) (name = branch), (ref = ''), (agreed = false)
  if (!ref.startsWith('refs/remotes/')) ref = under + name
  const there = (await git(repo, ['rev-parse', '--verify', '-q', ref], { okCodes: [0, 1] })).trim()
  return { remote, name, tracking: there ? ref.slice(13) : '', setUpstream: !up || !agreed, defaultBranch }
}

async function mrInfo(repo, target, source, { defaultTarget } = {}) {
  const head = await headInfo(repo)
  // the branch to merge: the given one, else the checked-out one
  const branch = source ? String(source).replace(/^(refs\/heads\/)/, '') : head.branch
  const oid = head.oid
  if (!branch) throw new GitError('Check out the branch you want to merge first (HEAD is detached)')
  if (/^-/.test(branch)) throw new GitError('bad branch name')
  const dest = await publishedAt(repo, branch)
  const { remote, defaultBranch } = dest
  if (!remote) throw new GitError('This repository has no remote to open a merge request on')
  const where = await remoteWhere(repo, remote)
  if (!where) throw new GitError('Could not tell where the remote is hosted')
  const isRemoteBranch = async (n) => !!(await git(repo, ['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${n}`], { okCodes: [0, 1] })).trim()
  const upstream = dest.tracking
  const remoteSource = dest.name
  const prefix = `refs/remotes/${remote}/`
  const targets = (await git(repo, ['for-each-ref', '--format=%(refname)', prefix]))
    .split('\n')
    .map((n) => n.slice(prefix.length))
    .filter((n) => n && n !== 'HEAD' && n !== remoteSource)
    .sort((a, b) => (a === defaultBranch ? -1 : b === defaultBranch ? 1 : a < b ? -1 : a > b ? 1 : 0))
  if (!target) target = defaultTarget ? (defaultBranch === remoteSource ? null : defaultBranch) : 'HEAD'
  // as written when that is a branch of the remote (one really named origin/release), else without the remote's name in front
  const targetName = target === null ? null : (await isRemoteBranch(String(target))) ? String(target) : String(target).replace(new RegExp(`^${escRe(remote)}/`), '')
  const targetRef = targetName === null ? null : (await isRemoteBranch(targetName)) ? `${remote}/${targetName}` : targetName
  // the source as git knows it: the local branch, or only its remote copy
  const hasLocal = !!(await git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { okCodes: [0, 1] })).trim()
  const sourceRef = hasLocal ? branch : `${remote}/${branch}`
  const cli = cliFor(where.kind)
  const toolsP = Promise.all([installed(cli), cliSignedIn(where.kind, where.host), hasGitLogin(where, repo), canInstall()])
  const full = (targetRef === null ? '' : await git(repo, ['log', '--format=%s%x1f%b%x1e', '-50', `${targetRef}..${sourceRef}`], { okCodes: [0, 128] }).catch(() => ''))
    .split('\x1e')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [subject, body = ''] = r.split('\x1f')
      return { subject: subject.trim(), body: body.trim() }
    })
  const commits = full.map((c) => c.subject)
  const defaults = await mrDefaults(repo, branch, full, where.kind, { targetRef, where })
  const ahead = upstream ? +(await git(repo, ['rev-list', '--count', `${upstream}..${sourceRef}`]).catch(() => '1')).trim() : null
  // commits the other way round (target has, source lacks): the person likely meant the reverse
  const reverse = targetRef === null ? 0 : +(await git(repo, ['rev-list', '--count', `${sourceRef}..${targetRef}`], { okCodes: [0, 128] }).catch(() => '0')).trim() || 0
  const [inst, signedIn, gitLogin, install] = await toolsP
  // via: how "Create now" will create it: 'cli' (gh/glab), 'git' (the saved Git login), or null (web page only)
  // Bitbucket: no CLI to install; its "sign in" step saves a token in Git (cli names what to set up)
  const tools = { cli: setupName(where.kind), installed: cli ? inst : true, signedIn, gitLogin, canInstall: cli ? install : false, via: signedIn ? 'cli' : gitLogin ? 'git' : null }
  return { source: branch, sourceRef, oid, target: targetName, ...(targetRef === null ? { targetRef } : {}), remote, upstream: upstream || null, needsPush: hasLocal && (!upstream || ahead > 0), setUpstream: dest.setUpstream, reverse, ...where, commits, defaults, tools, defaultBranch, remoteSource, targets }
}

/** The service's own "new merge request" page, prefilled: works with nothing installed. */
function mrWebUrl(info, { title, body, assignees = [], reviewers = [], removeSource, squash }) {
  const seg = (b) => encodeURIComponent(b).replace(/%2F/g, '/') // branch names keep their slashes in a path
  // pairs, so a key can repeat (GitLab's assignee_ids[])
  const q = (pairs) => pairs.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  // Bitbucket's form takes the branches only
  if (info.kind === 'bitbucket') return `${info.web}/pull-requests/new?${q([['source', info.remoteSource], ['dest', info.target]])}`
  if (info.kind === 'github')
    // GitHub's compare page takes assignees but not reviewers
    return `${info.web}/compare/${seg(info.target)}...${seg(info.remoteSource)}?${q([['expand', '1'], ['title', title], ['body', body], ['assignees', assignees.map((a) => a.username).join(',')]])}`
  return `${info.web}/-/merge_requests/new?${q([
    ['merge_request[source_branch]', info.remoteSource],
    ['merge_request[target_branch]', info.target],
    ['merge_request[title]', title],
    ['merge_request[description]', body],
    ...assignees.map((a) => ['merge_request[assignee_ids][]', a.id]),
    ...reviewers.map((r) => ['merge_request[reviewer_ids][]', r.id]),
    ['merge_request[force_remove_source_branch]', removeSource ? '1' : removeSource === false ? '0' : undefined],
    ['merge_request[squash]', squash ? '1' : squash === false ? '0' : undefined]
  ])}`
}

/** Open a web page in the person's default browser (the worker is not limited to a click like frames are). */
function openInBrowser(url) {
  // https, and http too: self-hosted GitLab often runs on plain http inside a company network
  if (!/^https?:\/\/[^\s"]+$/.test(url) || process.env.GITX_NO_BROWSER) return Promise.resolve(false) // tests keep the browser closed
  const [opener, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]] // no shell, so "&" in the URL is safe
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]]
  const ok = (r) => r.code === 0 || r.code === null
  return runProc(opener, args, { timeout: 10_000 }).then(
    async (r) => {
      if (ok(r) || process.platform !== 'win32') return ok(r)
      // Windows fallback: the URL travels in an environment variable, never through a command line
      const p = await runProc('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:GITX_OPEN_URL'], { timeout: 15_000, env: { GITX_OPEN_URL: url } }).catch(() => null)
      return !!p && ok(p)
    },
    () => false
  )
}

const projectPath = (p) => encodeURIComponent(p) // GitLab: group/sub/project → group%2Fsub%2Fproject

const CLI_HTTP_401 = /\bHTTP\s+401\b|\b401\s+Unauthorized\b/i
/** Run gh or glab behind the per-host budget gate, classifying limit answers before releasing the slot. */
async function forgeCli(host, name, args, opts = {}) {
  const h = serviceHost(host)
  const kind = name === 'gh' ? 'github' : 'gitlab'
  const isSearch = name === 'gh' && args[0] === 'search'
  const scope = isSearch ? 'search' : 'host'
  const reqEpoch = blockEpoch
  const startBlockCount = opts.ctx?.who ? loginBlockCounter(opts.ctx) : 0
  const isDataCall = args[0] !== 'auth' && args[0] !== 'config' && args[0] !== '--version'
  const mutates = isMutatingCli(args)
  if (mutates) checkMutationDeadline()
  return budget
    .run(
      h,
      async () => {
        if (opts.startClearGen !== undefined && cacheClearGen !== opts.startClearGen) throw clearedError()
        if (mutates) checkMutationDeadline()
        const r = await runProc(name, args, opts)
        if (r.code === 0) {
          budget.noteOk(h, scope)
          if (isDataCall && !(opts.ctx?.who && loginBlockCounter(opts.ctx) !== startBlockCount)) {
            const exec = opts.ctx?.exec || execKey()
            if (isHostPossiblyBlocked(exec, h)) {
              const effCtx = opts.ctx?.who ? opts.ctx : await whoFor({ kind, host }, 'cli').then((who) => (who ? { exec, host: h, who } : null))
              if (effCtx) clearBlock(effCtx, reqEpoch)
            }
          }
          return r
        }
        const combined = `${r.stderr || ''}\n${r.stdout || ''}`
        const lim = classifyCli({ kind, text: combined, path: isSearch ? 'search' : '', now: now() })
        if (lim) {
          const until = budget.noteLimit(h, lim)
          const hold = budget.activeHold(h, lim.scope)
          throw new HoldError(h, hold ? hold.until : until, hold ? hold.scope : lim.scope)
        }
        if (CLI_HTTP_401.test(combined)) {
          const exec = opts.ctx?.exec || execKey()
          const effCtx = opts.ctx?.who ? opts.ctx : await whoFor({ kind, host }, 'cli').then((who) => (who ? { exec, host: h, who } : null))
          if (effCtx) blockHost(effCtx, combined.trim().split('\n').slice(-1)[0] || `HTTP 401 on ${host}`)
        }
        return r
      },
      { scope }
    )
    .catch((e) => {
      if (e instanceof HoldError || e instanceof BudgetError) markRefused()
      throw e
    })
}

/** One REST call through gh/glab (`via: 'cli'`) or the saved Git login. */
async function forgeCall(w, via, method, apiPath, body, cwd, ctx, etagKey, etagOut, startClearGen) {
  if (startClearGen !== undefined && cacheClearGen !== startClearGen) throw clearedError()
  if (via === 'cli') {
    const bin = w.kind === 'github' ? 'gh' : 'glab'
    const args = ['api', '--hostname', w.host, '-X', method, apiPath.replace(/^\//, '')]
    if (body) args.push('-H', 'Content-Type: application/json', '--input', '-')
    const r = await forgeCli(w.host, bin, args, { cwd, input: body ? JSON.stringify(body) : undefined, timeout: 60_000, ctx, startClearGen })
    if (r.code !== 0) throw new GitError((r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n') || `${bin} api failed`)
    return jsonOf(r)
  }
  return forgeApi(w, method, apiPath.startsWith('/') ? apiPath : '/' + apiPath, { body, cwd, ctx, startClearGen, ...(etagKey ? { etagKey } : {}), ...(etagOut ? { etagOut } : {}) })
}

const PERSON = /^[\w.-]{1,100}$/
/** People of the project who can be assignees/reviewers, plus who "me" is and the project's MR defaults. */
async function mrPeople(repo, { query = '' } = {}) {
  const remote = await defaultRemote(repo)
  if (!remote) throw new GitError('This repository has no remote')
  const w = await remoteWhere(repo, remote)
  if (!w) throw new GitError('Could not tell where the remote is hosted')
  const via = await viaFor(w, repo)
  if (!via) return { people: [], me: null, via: null, kind: w.kind, defaults: {} }
  const q = String(query).slice(0, 60)
  if (w.kind === 'bitbucket') {
    // its people are Atlassian accounts, by uuid: the repository's default reviewers (Bitbucket adds
    // them only on its own form, so here they come pre-picked) and the workspace's members
    const ws = w.path.split('/')[0]
    const values = (u) => forgeApi(w, 'GET', u, { cwd: repo }).then((r) => (Array.isArray(r?.values) ? r.values : []), () => [])
    const [me, defaults, members] = await Promise.all([
      bitbucketUser(w, repo).catch(() => null),
      values(`/repositories/${w.path}/effective-default-reviewers?pagelen=100`),
      values(`/workspaces/${encodeURIComponent(ws)}/members?pagelen=100`)
    ])
    const person = (u) => u?.uuid && { id: u.uuid, username: bbWho(u), name: u.display_name || bbWho(u), avatar: u.links?.avatar?.href || '' }
    const byId = new Map()
    for (const u of [...defaults.map((d) => d.user), ...members.map((m) => m.user)]) {
      const x = person(u)
      if (x && !byId.has(x.id)) byId.set(x.id, x)
    }
    const people = [...byId.values()].filter((x) => !q || `${x.username} ${x.name}`.toLowerCase().includes(q.toLowerCase()))
    return {
      people,
      me: me ? person(me) : null,
      via,
      kind: 'bitbucket',
      defaults: { reviewers: defaults.map((d) => person(d.user)).filter((x) => x && x.id !== me?.uuid) }
    }
  }
  if (w.kind === 'github') {
    const [list, me] = await Promise.all([
      forgeCall(w, via, 'GET', `/repos/${w.path}/assignees?per_page=100`, null, repo).catch(() => []),
      forgeCall(w, via, 'GET', '/user', null, repo).catch(() => null)
    ])
    const people = (Array.isArray(list) ? list : []).map((u) => ({ id: u.id, username: u.login, name: u.name || u.login, avatar: u.avatar_url || '' }))
    return { people, me: me?.login ? { id: me.id, username: me.login, name: me.name || me.login } : null, via, kind: 'github', defaults: {} }
  }
  const p = projectPath(w.path)
  const [list, me, proj] = await Promise.all([
    forgeCall(w, via, 'GET', `/projects/${p}/members/all?per_page=100${q ? `&query=${encodeURIComponent(q)}` : ''}`, null, repo).catch(() => []),
    forgeCall(w, via, 'GET', '/user', null, repo).catch(() => null),
    forgeCall(w, via, 'GET', `/projects/${p}`, null, repo).catch(() => null)
  ])
  const people = (Array.isArray(list) ? list : []).filter((u) => u.state !== 'blocked').map((u) => ({ id: u.id, username: u.username, name: u.name || u.username, avatar: u.avatar_url || '' }))
  const squashOpt = proj?.squash_option || 'default_off'
  return {
    people,
    me: me?.username ? { id: me.id, username: me.username, name: me.name || me.username } : null,
    via,
    kind: 'gitlab',
    defaults: { removeSource: proj ? proj.remove_source_branch_after_merge !== false : undefined, squash: squashOpt === 'always' || squashOpt === 'default_on', squashLocked: squashOpt === 'always' || squashOpt === 'never' }
  }
}

/** Assignees / reviewers from the panel: [{ id, username }], checked. Bitbucket's are by account uuid ({…}). */
const BB_UUID = /^{[0-9a-f-]{1,64}}$/i
function cleanPeople(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 20)
    .filter((p) => p && (BB_UUID.test(String(p.id)) || (PERSON.test(String(p.username || '')) && Number.isInteger(+p.id))))
    .map((p) => (BB_UUID.test(String(p.id)) ? { id: String(p.id), username: String(p.username || '').slice(0, 100) } : { id: +p.id, username: String(p.username) }))
}

// ---------- pipelines (GitHub Actions runs / GitLab pipelines / Bitbucket Pipelines) ----------

const PIPE_STATE = (s, c) => {
  const v = String(c || s || '').toLowerCase()
  if (/^(success|passed|completed_success)$/.test(v)) return 'passed'
  if (/^(failure|failed|timed_out|startup_failure|action_required)$/.test(v)) return 'failed'
  if (/^(cancelled|canceled|skipped|manual|neutral|stale)$/.test(v)) return v === 'manual' ? 'manual' : 'canceled'
  if (/^(queued|pending|waiting|requested|created|preparing|scheduled|waiting_for_resource)$/.test(v)) return 'pending'
  if (/^(in_progress|running)$/.test(v)) return 'running'
  return v || 'unknown'
}
const secs = (a, b) => (a && b ? Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000)) : null)

async function pipeTarget(repo) {
  const remote = await defaultRemote(repo)
  if (!remote) throw new GitError('This repository has no remote')
  const w = await remoteWhere(repo, remote)
  if (!w) throw new GitError('Could not tell where the remote is hosted')
  const via = await viaFor(w, repo)
  if (!via && w.kind === 'bitbucket') throw new GitError(`Save a Bitbucket API token in Git first (MR / PR tab: Connect ${w.host})`)
  if (!via) throw new GitError(`Sign in to ${w.host} first: ${cliFor(w.kind)}, or a saved Git login with API access`)
  return { w, via }
}
const pipeId = (v) => {
  if (!/^\d{1,20}$/.test(String(v))) throw new GitError('bad pipeline or job id')
  return String(v)
}

/** Pipelines for a branch (default: the checked-out one), newest first. */
// Finished pipelines' details and commit titles, kept for the session (they never change).
const PIPE_DONE = new Set(['success', 'failed', 'canceled', 'skipped'])
const PIPE_MAX_AGE = 4000
const PIPE_RECENT_TTL = 10 * 60_000
const PIPE_WATCH_TTL = 25_000
const CLI_HTTP_403 = /\bHTTP\s+403\b|\b403\s+Forbidden\b/i
const CLI_HTTP_404 = /\bHTTP\s+404\b|\b404\s+Not\s+Found\b/i
const isPipeRunning = (state) => state === 'running' || state === 'pending'
const pipeWatchInterval = (kind) => Number(process.env.GITX_PIPE_WATCH) || (kind === 'bitbucket' ? 60_000 : 15_000)
const pipeWatches = new Map() // exec|repo -> watch state
const pipeRepoMeta = new Map() // exec|repo -> { exec, kind, host, projectPath, cacheKey, who, hasRunning, at, perCycle }
let pipeWatchAttempts = 0

function rowStageSig(r) {
  if (Array.isArray(r?.stages)) {
    return r.stages
      .map((s) => `${s?.state ?? ''}:${Array.isArray(s?.jobs) ? s.jobs.map((j) => j?.state ?? '').join(',') : s?.jobs ?? ''}`)
      .join(';')
  }
  if (Array.isArray(r?.jobs)) {
    return r.jobs.map((j) => j?.state ?? '').join(',')
  }
  return null
}

function pipeWatchSig(rows, prevSig = null) {
  const prevStages = prevSig?.stages || null
  const stages = new Map()
  const parts = []
  for (const r of Array.isArray(rows) ? rows : []) {
    const id = String(r?.id ?? '')
    const state = String(r?.state ?? '')
    let st = rowStageSig(r)
    if (st === null && prevStages && prevStages.has(id)) st = prevStages.get(id)
    if (st !== null) stages.set(id, st)
    parts.push(st !== null ? `${id}=${state}[${st}]` : `${id}=${state}`)
  }
  return { text: parts.join('|'), stages }
}

function pruneWatchSurfaces(watch) {
  const t = now()
  const ks = pipeRepoMeta.get(watch.key)?.knownSurfaces
  for (const [sid, seenAt] of watch.surfaces) {
    if (t - seenAt >= PIPE_WATCH_TTL) {
      watch.surfaces.delete(sid)
      ks?.delete(sid)
    }
  }
  if (ks instanceof Map && ks.size > 0) {
    for (const [sid, entry] of ks) {
      if (!watch.surfaces.has(sid) && t - entry.at >= PIPE_WATCH_TTL) ks.delete(sid)
    }
  }
}

const ownsWatch = (watch) => Boolean(watch && pipeWatches.get(watch.key) === watch)

function earliestWatchExpiry(watch) {
  let minExp = Infinity
  for (const seenAt of watch.surfaces.values()) {
    const exp = seenAt + PIPE_WATCH_TTL
    if (exp < minExp) minExp = exp
  }
  return minExp
}

function computeWatchWakeAt(watch) {
  const held = watch.host ? budget.holdUntil(watch.host, 'host') : 0
  return Math.min(Math.max(watch.nextAt, held), earliestWatchExpiry(watch))
}

function dropWatch(watch) {
  stopWatchTimer(watch)
  if (ownsWatch(watch)) pipeWatches.delete(watch.key)
}

function clearPipeRunningForCacheKey(cacheKeyToMatch) {
  if (!cacheKeyToMatch) return
  for (const pm of pipeRepoMeta.values()) {
    if (pm.cacheKey === cacheKeyToMatch) pm.hasRunning = false
  }
  for (const w of pipeWatches.values()) {
    if (w.cacheKey === cacheKeyToMatch) {
      w.hasRunning = false
      stopWatchTimer(w)
    }
  }
}

function clearPipeRunningForWatchKey(watchKey) {
  if (!watchKey) return
  const pm = pipeRepoMeta.get(watchKey)
  if (pm && !pm.cacheKey) pm.hasRunning = false
  const w = pipeWatches.get(watchKey)
  if (w && !w.cacheKey) {
    w.hasRunning = false
    stopWatchTimer(w)
  }
}

function bbWatchDemands(bk, extraWatch = null) {
  const out = []
  const seen = new Set()
  const add = (w) => {
    if (!w || seen.has(w.key) || w.kind !== 'bitbucket' || `${w.exec}|${w.host}` !== bk || !w.hasRunning) return
    pruneWatchSurfaces(w)
    if (w.surfaces.size === 0 && w !== extraWatch) return
    seen.add(w.key)
    out.push({ id: `watch:${w.key}`, base: Number(process.env.GITX_PIPE_WATCH) || 60_000, perCycle: w.perCycle || 2, keep: true })
  }
  for (const w of pipeWatches.values()) add(w)
  if (extraWatch) add(extraWatch)
  return out
}

function pipeWatchIntervalFor(watch) {
  if (!watch || watch.kind !== 'bitbucket') return pipeWatchInterval(watch?.kind || 'gitlab')
  const base = Number(process.env.GITX_PIPE_WATCH) || 60_000
  if (process.env.GITX_PIPE_WATCH) return base
  const bk = `${watch.exec}|${watch.host}`
  const inboxPerCycle = bbLastPerCycle.get(bk) || 0
  const demands = [
    ...(inboxPerCycle > 0 ? [{ id: 'inbox', base: baseInboxInterval(), perCycle: inboxPerCycle }] : []),
    ...bbWatchDemands(bk, watch)
  ]
  if (!demands.length) return base
  const planned = budget.plan({ who: bk, hourly: BITBUCKET_HOURLY, demands })
  return planned[`watch:${watch.key}`] || base
}

const pipeIntervalFor = (kind, rows, watchKey) => {
  if (!Array.isArray(rows) || !rows.some((r) => isPipeRunning(r?.state))) return null
  const watch = watchKey ? pipeWatches.get(watchKey) : null
  if (watch && kind === 'bitbucket') return pipeWatchIntervalFor(watch)
  return pipeWatchInterval(kind)
}

function stopWatchTimer(watch) {
  if (watch?.timer) {
    untrackTimer(watch.timer)
    watch.timer = null
  }
}

function armWatchTimer(watch) {
  stopWatchTimer(watch)
  if (stopped || !ownsWatch(watch) || !watch.hasRunning || watch.inFlight) return
  pruneWatchSurfaces(watch)
  if (watch.surfaces.size === 0) {
    dropWatch(watch)
    return
  }
  const t = now()
  const held = watch.host ? budget.holdUntil(watch.host, 'host') : 0
  if (held > watch.nextAt) watch.nextAt = held
  const wakeAt = Math.min(watch.nextAt, earliestWatchExpiry(watch))
  watch.wakeAt = wakeAt
  const delay = Math.max(1, Math.min(wakeAt - t, 2_147_483_647))
  watch.timer = trackTimeout(() => {
    watch.timer = null
    if (!ownsWatch(watch)) return
    trackPipeRefresh(runWatchTick(watch))
  }, delay)
}

function syncPipeWatchState(watchKey, meta) {
  const prev = pipeRepoMeta.get(watchKey) || {}
  const knownSurfaces = prev.knownSurfaces instanceof Map ? prev.knownSurfaces : new Map()
  if (meta.sig && meta.knownSurface) knownSurfaces.set(meta.knownSurface, { sig: meta.sig.text, at: now() })
  const watch = pipeWatches.get(watchKey)
  if (!watch && knownSurfaces.size > 0) {
    const t = now()
    for (const [sid, entry] of knownSurfaces) {
      if (t - entry.at >= PIPE_WATCH_TTL) knownSurfaces.delete(sid)
    }
  }
  const merged = { ...prev, ...meta, knownSurfaces, exec: meta.exec || prev.exec || execKey(), perCycle: meta.perCycle > 0 ? meta.perCycle : prev.perCycle || 2 }
  delete merged.knownSurface
  pipeRepoMeta.set(watchKey, merged)
  if (!watch) return
  if (merged.kind) watch.kind = merged.kind
  if (merged.host) watch.host = merged.host
  if (merged.rawHost) watch.rawHost = merged.rawHost
  if (merged.protocol) watch.protocol = merged.protocol
  if (merged.projectPath) watch.projectPath = merged.projectPath
  if ('via' in meta) watch.via = meta.via
  if ('cacheKey' in meta) watch.cacheKey = meta.cacheKey
  if ('who' in meta) watch.who = meta.who
  watch.hasRunning = !!merged.hasRunning
  if ('sig' in merged) watch.lastSig = merged.sig
  if (merged.perCycle > 0) watch.perCycle = merged.perCycle
  if (!watch.hasRunning) {
    stopWatchTimer(watch)
  } else if (!watch.inFlight) {
    pruneWatchSurfaces(watch)
    if (watch.surfaces.size > 0) {
      if (watch.lastAttemptAt === 0) {
        watch.lastAttemptAt = now()
        watch.nextAt = watch.lastAttemptAt + pipeWatchIntervalFor(watch)
      }
      const nextWake = computeWatchWakeAt(watch)
      if (!watch.timer || watch.wakeAt !== nextWake) armWatchTimer(watch)
    } else {
      dropWatch(watch)
    }
  }
}

async function runWatchTick(watch) {
  if (stopped || !ownsWatch(watch) || watch.inFlight) return
  pruneWatchSurfaces(watch)
  if (watch.surfaces.size === 0) {
    dropWatch(watch)
    return
  }
  if (!watch.hasRunning) {
    stopWatchTimer(watch)
    return
  }
  const t = now()
  if (t < watch.nextAt) {
    armWatchTimer(watch)
    return
  }
  const held = watch.host ? budget.holdUntil(watch.host, 'host') : 0
  if (held > t) {
    watch.nextAt = Math.max(watch.nextAt, held)
    armWatchTimer(watch)
    return
  }
  watch.inFlight = true
  stopWatchTimer(watch)
  const attemptStart = now()
  watch.lastAttemptAt = attemptStart
  pipeWatchAttempts++
  try {
    await onHost(watch.execHost, () =>
      budget.background(() => pipelines(watch.repo, { all: true, fresh: true, _fromWatch: true, _watch: watch }))
    )
    if (!stopped && ownsWatch(watch) && watch.hasRunning) {
      watch.nextAt = attemptStart + pipeWatchIntervalFor(watch)
    }
  } catch (e) {
    if (e?.watchCancelled) {
      // Panel hid or expired while tick was in flight; stop quietly without mutating nextAt
    } else if (e instanceof BudgetError) {
      if (ownsWatch(watch)) watch.nextAt = Math.max(attemptStart + pipeWatchIntervalFor(watch), e.retryAt)
    } else if (e instanceof HoldError) {
      if (ownsWatch(watch)) watch.nextAt = Math.max(attemptStart + pipeWatchIntervalFor(watch), e.until)
    } else if (e?.status === 401 || (e?.status === 403 && !isLimitError(e))) {
      if (ownsWatch(watch) && (!e?.pipeCacheKey || !watch.cacheKey || watch.cacheKey === e.pipeCacheKey)) {
        watch.hasRunning = false
        stopWatchTimer(watch)
        if (watch.cacheKey) clearPipeRunningForCacheKey(watch.cacheKey)
        else clearPipeRunningForWatchKey(watch.key)
      }
    } else {
      if (ownsWatch(watch)) watch.nextAt = attemptStart + pipeWatchIntervalFor(watch)
    }
  } finally {
    watch.inFlight = false
    if (!stopped && ownsWatch(watch)) armWatchTimer(watch)
  }
}

async function tickPipeWatches() {
  if (stopped) return
  const list = [...pipeWatches.values()]
  const jobs = []
  for (const watch of list) {
    if (!ownsWatch(watch)) continue
    pruneWatchSurfaces(watch)
    if (watch.surfaces.size === 0) {
      dropWatch(watch)
      continue
    }
    if (!watch.hasRunning || watch.inFlight) continue
    if (now() >= watch.nextAt) {
      jobs.push(trackPipeRefresh(runWatchTick(watch)))
    }
  }
  if (jobs.length) await Promise.allSettled(jobs)
}

async function pipeWatchAccountCheck(repo, meta, watch) {
  const who = meta?.who || watch?.who || null
  const ck = watch?.cacheKey || meta?.cacheKey || null
  if (!who && !ck) return { ok: true, currentWho: null }
  const exec = meta?.exec || watch?.exec || execKey()
  const host = meta?.host || watch?.host || null
  const kind = meta?.kind || watch?.kind || null
  const via = meta?.via || watch?.via || null
  if (host) {
    const hint = !cacheOff() ? viaHints.get(`${exec}|${host}`) || null : null
    if (via && hint && hint !== via) return { ok: false, currentWho: null }
    if (who && hostBlocked({ exec, host, who })) return { ok: false, currentWho: null }
  }
  if (!who) return { ok: true, currentWho: null }
  if (via === 'cli') {
    const currentWho = await onHost(execToHost(exec), () =>
      kind === 'github' ? slow(`watch-gh-user|${serviceHost(host)}`, () => ghConfigUser(host), 30_000) : kind === 'gitlab' ? glabConfigUser(host) : null
    )
    return { ok: currentWho === who, currentWho }
  }
  if (via === 'git' && host) {
    const currentWho = await whoFor(
      { kind, host: meta?.rawHost || watch?.rawHost || host, protocol: meta?.protocol || watch?.protocol || 'https' },
      'git',
      repo
    )
    return { ok: currentWho === who, currentWho }
  }
  return { ok: true, currentWho: who }
}

async function pipelinesWatch(repo, { visible, id } = {}) {
  repo = req(repo, 'repo')
  const surfaceId = String(id || 'default')
  const exec = execKey()
  const execHost = currentHost()
  const watchKey = `${exec}|${repo}`
  const locator = toLocator(repo)
  let meta = pipeRepoMeta.get(watchKey) || null
  let watch = pipeWatches.get(watchKey) || null
  let droppedAccount = false
  if (visible && (meta || watch)) {
    const checkedWho = meta?.who || watch?.who || null
    const idCheck = await pipeWatchAccountCheck(repo, meta, watch)
    meta = pipeRepoMeta.get(watchKey) || null
    watch = pipeWatches.get(watchKey) || null
    if (!idCheck.ok) {
      const sameStored = !checkedWho || (meta?.who ?? watch?.who ?? null) === checkedWho
      if (sameStored) {
        droppedAccount = true
        pipeRepoMeta.delete(watchKey)
        meta = null
        if (watch) {
          if (idCheck.currentWho === null && watch.hasRunning) {
            watch.cacheKey = null
            watch.who = null
            watch.via = null
            watch.lastSig = null
          } else {
            dropWatch(watch)
            watch = null
          }
        }
      }
    }
  }
  if (!meta && !droppedAccount && visible && !cacheOff() && cache) {
    try {
      const { w, via, ctx } = await pipeTargetAndCtx(repo, true, false, false)
      if (w && via) {
        const ck = ctx ? cacheKey({ exec: ctx.exec, host: ctx.host, who: ctx.who, kind: 'pipes', id: w.path }) : null
        const blocked = Boolean(ctx && hostBlocked(ctx))
        const entry = !blocked && ck ? cache.get(ck) : null
        const rows = Array.isArray(entry?.value?.rows) ? entry.value.rows : null
        const runCnt = rows ? rows.filter((r) => isPipeRunning(r?.state)).length : 0
        meta = {
          exec,
          kind: w.kind,
          host: serviceHost(w.host),
          rawHost: w.host,
          protocol: w.protocol,
          projectPath: w.path,
          via: ctx?.via || via || null,
          cacheKey: ck,
          who: ctx?.who || null,
          hasRunning: !blocked && runCnt > 0,
          at: entry?.at ?? null,
          perCycle: Math.max(1, 1 + runCnt)
        }
        pipeRepoMeta.set(watchKey, meta)
      }
    } catch {}
  }
  watch = pipeWatches.get(watchKey) || null
  if (visible) {
    if (!watch) {
      watch = {
        key: watchKey,
        exec,
        execHost,
        repo,
        locator,
        kind: meta?.kind || null,
        host: meta?.host || null,
        rawHost: meta?.rawHost || null,
        protocol: meta?.protocol || null,
        projectPath: meta?.projectPath || null,
        via: meta?.via || null,
        cacheKey: meta?.cacheKey || null,
        who: meta?.who || null,
        surfaces: new Map(),
        hasRunning: !!meta?.hasRunning,
        lastSig: meta?.sig ?? null,
        perCycle: meta?.perCycle || 2,
        lastAttemptAt: 0,
        nextAt: 0,
        wakeAt: 0,
        timer: null,
        inFlight: false
      }
      pipeWatches.set(watchKey, watch)
    } else {
      watch.locator = locator
      if (meta) {
        watch.kind = meta.kind || watch.kind
        watch.host = meta.host || watch.host
        watch.rawHost = meta.rawHost || watch.rawHost
        watch.protocol = meta.protocol || watch.protocol
        watch.projectPath = meta.projectPath || watch.projectPath
        watch.via = meta.via || watch.via
        watch.cacheKey = meta.cacheKey || watch.cacheKey
        watch.who = meta.who || watch.who
        watch.hasRunning = !!meta.hasRunning
        if ('sig' in meta) watch.lastSig = meta.sig
        if (meta.perCycle > 0) watch.perCycle = meta.perCycle
      }
    }
    pruneWatchSurfaces(watch)
    const seenNow = now()
    watch.surfaces.set(surfaceId, seenNow)
    const ksEntry = meta?.knownSurfaces?.get(surfaceId)
    if (ksEntry) ksEntry.at = seenNow
    if (watch.host) recordPipeRepo(watch.host, locator, watch.who)
    if (watch.hasRunning) {
      if (watch.lastAttemptAt === 0) {
        watch.lastAttemptAt = now()
        watch.nextAt = watch.lastAttemptAt + pipeWatchIntervalFor(watch)
      }
      if (!watch.inFlight) {
        const nextWake = computeWatchWakeAt(watch)
        if (!watch.timer || watch.wakeAt !== nextWake) armWatchTimer(watch)
      }
    } else {
      stopWatchTimer(watch)
    }
  } else {
    meta?.knownSurfaces?.delete(surfaceId)
    if (watch) {
      watch.surfaces.delete(surfaceId)
      pruneWatchSurfaces(watch)
      if (watch.surfaces.size === 0) {
        dropWatch(watch)
      } else if (watch.hasRunning && !watch.inFlight) {
        const nextWake = computeWatchWakeAt(watch)
        if (!watch.timer || watch.wakeAt !== nextWake) armWatchTimer(watch)
      }
    }
  }
  const ck = watch?.cacheKey || meta?.cacheKey || null
  const at = !cacheOff() && ck && cache ? (cache.get(ck)?.at ?? null) : null
  const curSig = watch?.lastSig || meta?.sig || null
  const known = at !== null || Boolean(curSig && meta?.knownSurfaces?.get(surfaceId)?.sig === curSig.text)
  return { ok: true, at, known }
}
const pipeHoldsFor = (host) => {
  const sh = serviceHost(host)
  return budget.holds().filter((x) => x.host === sh && x.scope === 'host')
}
const pipeRecentRepos = new Map() // exec|serviceHost|locator -> { exec, host, repo, who, at }
const pipeHeldHosts = new Set() // serviceHost with known active host hold
const notifiedBlockedPipes = new Map() // exec|host|who|locator -> notifGen
const forcedPipesInFlight = new Map() // cacheKey -> { seq, promise, err, fromBackground, hasUserCaller }
const activePipeJob = new Map() // cacheKey -> { seq, err, perCycle }
const latestPipeFetchSeq = new Map() // cacheKey -> seq of latest runFetch started
let pipeFetchSeq = 0
const pipeRefreshes = new Set()
const pipeChangeCallbacks = new Map() // key|locator -> fn
const pipeErrorCallbacks = new Map() // key|locator -> fn
const pipeActionSeqByProj = new Map() // exec|host|projPath -> seq
const pipePendingDeletes = new Map() // exec|host|projPath -> Set<id> | 'ALL'
let pipeActionSeq = 0

function trackPipeRefresh(p) {
  const safe = Promise.resolve(p).catch(() => {})
  pipeRefreshes.add(safe)
  safe.finally(() => pipeRefreshes.delete(safe))
  return trackPoll(safe)
}

function recordPipeRepo(host, repoLocator, who = null) {
  const sh = serviceHost(host)
  const t = now()
  const cutoff = t - PIPE_RECENT_TTL
  for (const [k, rec] of pipeRecentRepos) {
    if (rec.at < cutoff) pipeRecentRepos.delete(k)
  }
  const rk = `${execKey()}|${sh}|${repoLocator}`
  const prev = pipeRecentRepos.get(rk)
  pipeRecentRepos.set(rk, { exec: execKey(), host: sh, repo: repoLocator, who: who ?? prev?.who ?? null, at: t })
  if (budget.holdUntil(sh, 'host') > t) pipeHeldHosts.add(sh)
}

function pipesBlockedChanged(ctx, notifGen) {
  if (stopped || !ctx?.host || !ctx?.who) return
  const sh = serviceHost(ctx.host)
  const t = now()
  const cutoff = t - PIPE_RECENT_TTL
  const posted = new Set()
  const maybePost = (exec, repo) => {
    const nk = `${exec}|${sh}|${ctx.who}|${repo}`
    if (posted.has(repo) || notifiedBlockedPipes.get(nk) === notifGen) return
    posted.add(repo)
    notifiedBlockedPipes.set(nk, notifGen)
    ORCA?.panels?.post?.('pipelines.changed', { repo })
  }
  for (const [k, rec] of pipeRecentRepos) {
    if (rec.at < cutoff) {
      pipeRecentRepos.delete(k)
      continue
    }
    if (rec.host === sh && (rec.who === ctx.who || (rec.who == null && rec.exec === ctx.exec))) {
      maybePost(rec.exec, rec.repo)
    }
  }
  for (const pm of pipeRepoMeta.values()) {
    if (pm.host === sh && (pm.who === ctx.who || (pm.who == null && pm.exec === ctx.exec))) {
      pm.hasRunning = false
    }
  }
  for (const watch of [...pipeWatches.values()]) {
    pruneWatchSurfaces(watch)
    if (watch.surfaces.size === 0) {
      dropWatch(watch)
      continue
    }
    if (watch.host === sh && (watch.who === ctx.who || (watch.who == null && watch.exec === ctx.exec))) {
      watch.hasRunning = false
      stopWatchTimer(watch)
      maybePost(watch.exec, watch.locator)
    }
  }
}

function pipesHoldChanged(host) {
  if (stopped || !host) return
  const sh = serviceHost(host)
  const t = now()
  const active = budget.holdUntil(sh, 'host') > t
  const wasActive = pipeHeldHosts.has(sh)
  if (active) pipeHeldHosts.add(sh)
  else pipeHeldHosts.delete(sh)
  if (active === wasActive) return
  const cutoff = t - PIPE_RECENT_TTL
  const posted = new Set()
  for (const [k, rec] of pipeRecentRepos) {
    if (rec.at < cutoff) {
      pipeRecentRepos.delete(k)
      continue
    }
    if (rec.host === sh && !posted.has(rec.repo)) {
      posted.add(rec.repo)
      ORCA?.panels?.post?.('pipelines.changed', { repo: rec.repo })
    }
  }
  for (const watch of [...pipeWatches.values()]) {
    pruneWatchSurfaces(watch)
    if (watch.surfaces.size === 0) {
      dropWatch(watch)
      continue
    }
    if (watch.host === sh) {
      if (!posted.has(watch.locator)) {
        posted.add(watch.locator)
        ORCA?.panels?.post?.('pipelines.changed', { repo: watch.locator })
      }
      if (watch.hasRunning && !watch.inFlight) armWatchTimer(watch)
    }
  }
}

function normalizePipeCliErr(via, err) {
  if (via !== 'cli' || !err || err.status) return err
  const msg = String(err.message || '')
  if (CLI_HTTP_401.test(msg)) err.status = 401
  else if (CLI_HTTP_403.test(msg) && !isLimitError(err)) err.status = 403
  return err
}

function isPipeAbortErr(err, via) {
  if (!err) return false
  if (err.cacheCleared || err.watchCancelled || err instanceof HoldError || err instanceof BudgetError || isLimitError(err) || err.status === 401) return true
  if (via === 'cli' && CLI_HTTP_401.test(String(err.message || ''))) return true
  return false
}

async function pipeTargetAndCtx(repo, useHints, needDetailCtx = false, allowHintRefresh = true) {
  const localOnly = !allowHintRefresh
  const remote = await defaultRemote(repo)
  if (!remote) {
    if (localOnly) return { w: null, via: null, ctx: null }
    throw new GitError('This repository has no remote')
  }
  const w = await remoteWhere(repo, remote, { localOnly })
  if (!w) {
    if (localOnly) return { w: null, via: null, ctx: null }
    throw new GitError('Could not tell where the remote is hosted')
  }
  let via = null
  if (useHints && !cacheOff()) {
    const exec = execKey()
    const sh = serviceHost(w.host)
    const hint = viaHints.get(`${exec}|${sh}`) || null
    const cli = cliFor(w.kind)
    if (hint === 'cli' && cli) {
      via = 'cli'
      if (allowHintRefresh) refreshViaHint(w, repo, 'cli')
    } else if (hint === 'git' && (await hasGitLogin(w, repo))) {
      via = 'git'
      if (cli && allowHintRefresh) refreshViaHint(w, repo, 'git')
    }
  }
  if (!via) {
    if (localOnly) {
      const cliMemo = await cliSignedInMemo(w.kind, w.host)
      if (cliMemo === true) via = 'cli'
      else if (cliMemo === false && (await hasGitLogin(w, repo))) via = 'git'
      else return { w, via: null, ctx: null }
    } else {
      let cliHold = false
      try {
        via = await viaFor(w, repo)
      } catch (e) {
        if (e instanceof HoldError) {
          if (cacheOff()) throw e
          cliHold = true
          via = (await hasGitLogin(w, repo)) ? 'git' : 'cli'
        } else {
          throw e
        }
      }
      if (!cliHold && via && !cacheOff()) saveViaHint(execKey(), serviceHost(w.host), via)
    }
  }
  if (!via && w.kind === 'bitbucket') throw new GitError(`Save a Bitbucket API token in Git first (MR / PR tab: Connect ${w.host})`)
  if (!via) throw new GitError(`Sign in to ${w.host} first: ${cliFor(w.kind)}, or a saved Git login with API access`)
  const needCtx = !cacheOff() || (needDetailCtx && (w.kind === 'gitlab' || w.kind === 'bitbucket'))
  const ctx = needCtx ? await ctxFor(w, null, via, repo) : null
  return { w, via, ctx }
}

function pipeShell(w, b) {
  if (w.kind === 'bitbucket') return { kind: 'bitbucket', host: w.host, branch: b, web: `${w.web}/pipelines`, caps: { retryJob: false, retryFailed: false } }
  if (w.kind === 'github') return { kind: 'github', host: w.host, branch: b, web: `${w.web}/actions` }
  return { kind: 'gitlab', host: w.host, branch: b, web: `${w.web}/-/pipelines` }
}

function pipeOnChange(key, repoLocator, host, onAccepted = null) {
  const ck = `${key}|${repoLocator}`
  let fn = pipeChangeCallbacks.get(ck)
  if (!fn) {
    const sh = serviceHost(host)
    fn = (k, val, info) => {
      if (stopped) return
      if (!info?.meta && val?.full === true && Array.isArray(val.rows)) {
        try {
          fn.onAccepted?.(val.rows)
        } catch {}
      }
      if (info?.meta && budget.holdUntil(sh, 'host') > now()) return
      ORCA?.panels?.post?.('pipelines.changed', { repo: repoLocator })
    }
    pipeChangeCallbacks.set(ck, fn)
  }
  if (onAccepted) fn.onAccepted = onAccepted
  return fn
}

function notifyPipeBlocked(ctx, repoLocator) {
  if (stopped || !ctx?.who) return
  const prefix = loginPrefix(ctx)
  const blk = blockedLogins.get(prefix)
  const gen = blk?.notifGen || blockNotifGen
  const nk = `${ctx.exec}|${serviceHost(ctx.host)}|${ctx.who}|${repoLocator}`
  if (notifiedBlockedPipes.get(nk) === gen) return
  notifiedBlockedPipes.set(nk, gen)
  ORCA?.panels?.post?.('pipelines.changed', { repo: repoLocator })
}

function pipeOnError(key, repoLocator, ctx) {
  const ck = `${key}|${repoLocator}`
  let fn = pipeErrorCallbacks.get(ck)
  if (!fn) {
    fn = (k, err) => {
      if (stopped) return
      if (err?.status === 401) {
        if (!hostBlocked(ctx)) blockHost(ctx, err.message)
        notifyPipeBlocked(ctx, repoLocator)
      } else if (err?.status === 403 && !isLimitError(err)) {
        const existed = cache?.get(k) !== null
        cache?.delete(k)
        clearPipeRunningForCacheKey(k)
        if (existed) ORCA?.panels?.post?.('pipelines.changed', { repo: repoLocator })
      }
    }
    pipeErrorCallbacks.set(ck, fn)
  }
  return fn
}

const pipeDetailKey = (ctx, projPath, id) => cacheKey({ exec: ctx.exec, host: ctx.host, who: ctx.who, kind: 'pipe', id: `${projPath}#${id}` })
const pipeProjectPrefix = (ctx, projPath) => JSON.stringify([ctx.exec, ctx.host, ctx.who, 'pipe', `${projPath}#`]).slice(0, -2)
const pipeProjKey = (w) => `${execKey()}|${serviceHost(w.host)}|${w.path}`
const commitTitleKey = (ctx, projPath, sha) => cacheKey({ exec: ctx.exec, host: ctx.host, who: ctx.who, kind: 'commit', id: `${projPath}#${sha}` })
const commitTitleInFlight = new Map() // key -> Promise<{ ok: boolean, title: string }> (in-flight dedupe only; never persists)

function markPipeAction(w, pipeIdToClear) {
  if (!w) return
  const pk = pipeProjKey(w)
  pipeActionSeqByProj.set(pk, ++pipeActionSeq)
  if (pipeIdToClear == null) {
    pipePendingDeletes.set(pk, 'ALL')
  } else {
    const prev = pipePendingDeletes.get(pk)
    if (prev !== 'ALL') {
      const set = prev || new Set()
      set.add(String(pipeIdToClear))
      pipePendingDeletes.set(pk, set)
    }
  }
}

function drainPendingPipeDeletes(ctx, w) {
  if (!ctx || !cache) return
  const pk = pipeProjKey(w)
  const pend = pipePendingDeletes.get(pk)
  if (!pend) return
  pipePendingDeletes.delete(pk)
  if (pend === 'ALL') {
    cache.deletePrefix(pipeProjectPrefix(ctx, w.path))
  } else {
    for (const id of pend) cache.delete(pipeDetailKey(ctx, w.path, id))
  }
}

async function flushPipeWrites(ctx, writes, startGen, projKey, fetchStartActSeq, startBlockCount, startClearGen) {
  if (!writes.length || !ctx || !cache || stopped || hostBlocked(ctx)) return
  if (startClearGen !== undefined && cacheClearGen !== startClearGen) return
  if (startBlockCount !== undefined && loginBlockCounter(ctx) !== startBlockCount) return
  if (projKey && (pipeActionSeqByProj.get(projKey) || 0) !== fetchStartActSeq) return
  if (ctx.via === 'cli' && !(await cliIdentityStillMatches(ctx))) return
  if (startClearGen !== undefined && cacheClearGen !== startClearGen) return
  if (hostBlocked(ctx) || (startBlockCount !== undefined && loginBlockCounter(ctx) !== startBlockCount)) return
  if (projKey && (pipeActionSeqByProj.get(projKey) || 0) !== fetchStartActSeq) return
  const t = now()
  for (const [k, v] of writes) {
    cache.set(k, v, { at: t, gen: startGen })
  }
}

function schedulePipesRefresh(repo, w, via, pipeIdToClear) {
  markPipeAction(w, pipeIdToClear)
  if (cacheOff() || !ORCA || !w || stopped) return
  const afterActionSeq = ++forceFetchSeq
  const execHost = currentHost()
  const p = onHost(execHost, async () => {
    if (cache) {
      const actCtx = await ctxFor(w, null, via, repo).catch(() => null)
      if (actCtx) drainPendingPipeDeletes(actCtx, w)
    }
    await pipelines(repo, { all: true, fresh: true, _afterActionSeq: afterActionSeq })
  }).catch(() => {})
  trackPipeRefresh(p)
}

function commitTitle(w, via, p, sha, repo, ctx, pendingWrites, localTitles = null, startClearGen = cacheClearGen) {
  if (!sha) return Promise.resolve({ ok: true, title: '' })
  if (cacheClearGen !== startClearGen) return Promise.resolve({ ok: false, title: '' })
  const ck = ctx?.who && cache ? commitTitleKey(ctx, w.path, sha) : null
  if (ck) {
    const hit = cache.get(ck)
    if (hit !== null && typeof hit.value === 'string') return Promise.resolve({ ok: true, title: hit.value })
  }
  const sharedMap = ctx?.who ? commitTitleInFlight : localTitles
  const dedupeKey = ctx?.who ? ck || `${ctx.exec}|${ctx.host}|${ctx.who}|${w.path}|${sha}` : sha
  if (sharedMap?.has(dedupeKey)) return sharedMap.get(dedupeKey)
  const pr = forgeCall(w, via, 'GET', `/projects/${p}/repository/commits/${sha}`, null, repo, ctx, null, null, startClearGen)
    .then(
      (c) => {
        if (cacheClearGen !== startClearGen) return { ok: false, title: '' }
        if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.title !== 'string') {
          return { ok: false, title: '' }
        }
        if (ck && pendingWrites) pendingWrites.push([ck, c.title])
        return { ok: true, title: c.title }
      },
      (e) => {
        if (isPipeAbortErr(e, via)) throw e
        return { ok: false, title: '' } // a failure is not remembered
      }
    )
    .finally(() => {
      if (sharedMap === commitTitleInFlight && commitTitleInFlight.get(dedupeKey) === pr) commitTitleInFlight.delete(dedupeKey)
    })
  if (sharedMap) sharedMap.set(dedupeKey, pr)
  return pr
}

async function fetchPipelinesRows(w, via, repo, { b, sha, n, details, ctx, stats, shouldStop, etagOut, startBlockCount, startClearGen = cacheClearGen } = {}) {
  const checkStop = () => {
    if (cacheClearGen !== startClearGen) throw clearedError()
    if (shouldStop?.()) throw Object.assign(new Error('watch cancelled'), { watchCancelled: true })
  }
  if (w.kind === 'bitbucket') {
    const res = await bitbucketPipelines(w, repo, { b, sha, n, details, ctx, stats, shouldStop, startBlockCount, startClearGen })
    return res.items
  }
  if (w.kind === 'github') {
    checkStop()
    const q = sha ? `head_sha=${encodeURIComponent(sha)}` : b ? `branch=${encodeURIComponent(b)}` : ''
    const etagKey = details && !b && !sha && ctx?.via === 'git' ? `pipes:${w.path}` : null
    const r = await forgeCall(w, via, 'GET', `/repos/${w.path}/actions/runs?per_page=${n}${q ? '&' + q : ''}`, null, repo, ctx, etagKey, etagOut, startClearGen)
    checkStop()
    if (!r || typeof r !== 'object' || !Array.isArray(r.workflow_runs) || r.workflow_runs.some((x) => !x || typeof x !== 'object' || x.id == null)) {
      throw new GitError(`${w.host}: unexpected pipelines answer`)
    }
    return r.workflow_runs.map((x) => ({
      id: x.id,
      name: x.name || x.display_title || 'workflow',
      title: x.display_title || x.head_commit?.message?.split('\n')[0] || '',
      state: PIPE_STATE(x.status, x.status === 'completed' ? x.conclusion : x.status),
      branch: x.head_branch,
      sha: x.head_sha,
      event: x.event,
      by: x.actor?.login || '',
      at: Date.parse(x.run_started_at || x.created_at) / 1000,
      duration: x.status === 'completed' ? secs(x.run_started_at || x.created_at, x.updated_at) : null,
      url: x.html_url
    }))
  }
  checkStop()
  const p = projectPath(w.path)
  const q = sha ? `sha=${encodeURIComponent(sha)}` : b ? `ref=${encodeURIComponent(b)}` : ''
  const list = await forgeCall(w, via, 'GET', `/projects/${p}/pipelines?per_page=${n}${q ? '&' + q : ''}`, null, repo, ctx, null, null, startClearGen)
  checkStop()
  if (!Array.isArray(list) || list.some((x) => !x || typeof x !== 'object' || x.id == null)) {
    throw new GitError(`${w.host}: unexpected pipelines answer`)
  }
  // The list lacks who started it, the commit's message and the stages: for the Pipelines tab, fetch
  // them for the newest runs, 8 at a time. A finished run never changes and a commit's title never
  // does, so both are kept: a refresh asks only about runs still going. light: the list alone.
  const extra = new Map()
  if (details) {
    checkStop()
    const projKey = pipeProjKey(w)
    const fetchStartActSeq = pipeActionSeqByProj.get(projKey) || 0
    drainPendingPipeDeletes(ctx, w)
    const startGen = cache?.gen ?? 0
    const pendingWrites = []
    const localTitles = new Map()
    const top = list.slice(0, 25)
    let i = 0
    let abortErr = null
    const worker = async () => {
      while (i < top.length && !abortErr) {
        if (cacheClearGen !== startClearGen) {
          abortErr ||= clearedError()
          return
        }
        if (shouldStop?.()) {
          abortErr ||= Object.assign(new Error('watch cancelled'), { watchCancelled: true })
          return
        }
        const x = top[i++]
        const rowState = PIPE_STATE(x.status)
        const marker = x.updated_at ?? null
        const pk = ctx && cache ? pipeDetailKey(ctx, w.path, x.id) : null
        if (pk) {
          if (isPipeRunning(rowState)) {
            cache.delete(pk)
          } else {
            const cached = cache.get(pk)?.value
            if (cached && cached.state === rowState && cached.marker === marker && cached.extra) {
              extra.set(x.id, cached.extra)
              continue
            }
            if (cached) cache.delete(pk)
          }
        }
        if (cacheClearGen !== startClearGen) {
          abortErr ||= clearedError()
          return
        }
        if (shouldStop?.()) {
          abortErr ||= Object.assign(new Error('watch cancelled'), { watchCancelled: true })
          return
        }
        const swallow = (e) => {
          if (isPipeAbortErr(e, via)) throw e
          return null
        }
        let d, jobs, titleRes
        try {
          ;[d, jobs, titleRes] = await Promise.all([
            forgeCall(w, via, 'GET', `/projects/${p}/pipelines/${x.id}`, null, repo, ctx, null, null, startClearGen).catch(swallow),
            forgeCall(w, via, 'GET', `/projects/${p}/pipelines/${x.id}/jobs?per_page=100`, null, repo, ctx, null, null, startClearGen).catch(swallow),
            commitTitle(w, via, p, x.sha, repo, ctx, pendingWrites, localTitles, startClearGen)
          ])
        } catch (e) {
          if (!abortErr) abortErr = e
          return
        }
        if (cacheClearGen !== startClearGen) {
          abortErr ||= clearedError()
          return
        }
        const validDetail = Boolean(d && typeof d === 'object' && !Array.isArray(d) && d.id != null && typeof d.status === 'string')
        const validJobs = Array.isArray(jobs) && jobs.every((j) => j && typeof j === 'object' && !Array.isArray(j) && typeof j.stage === 'string' && typeof j.status === 'string')
        const stages = []
        for (const j of validJobs ? jobs.slice().reverse() : []) {
          let s = stages.find((z) => z.name === j.stage)
          if (!s) stages.push((s = { name: j.stage, states: [] }))
          s.states.push(PIPE_STATE(j.status))
        }
        const trimD = validDetail
          ? {
              user: d.user ? { username: d.user.username, name: d.user.name } : null,
              name: d.name ?? null,
              tag: !!d.tag,
              duration: d.duration ?? null,
              finished_at: d.finished_at ?? null
            }
          : null
        const title = titleRes?.title || ''
        const e = { d: trimD, stages: validJobs ? stages.map((s) => ({ name: s.name, state: ['failed', 'running', 'pending', 'manual', 'canceled', 'skipped', 'passed'].find((k) => s.states.includes(k)) || 'passed', jobs: s.states.length })) : null, title }
        extra.set(x.id, e)
        if (pk && validDetail && validJobs && titleRes?.ok && PIPE_DONE.has(x.status) && !isPipeRunning(rowState)) {
          pendingWrites.push([pk, { state: rowState, marker, extra: e }])
        }
      }
    }
    await Promise.all(Array.from({ length: 8 }, worker))
    if (abortErr) throw abortErr
    checkStop()
    await flushPipeWrites(ctx, pendingWrites, startGen, projKey, fetchStartActSeq, startBlockCount, startClearGen)
  }
  checkStop()
  return list
    .map((x) => ({
      ...(() => {
        const e = extra.get(x.id)
        if (!e) return {}
        return { by: e.d?.user?.username || '', byName: e.d?.user?.name || '', commitTitle: e.title || e.d?.name || '', ...(e.stages ? { stages: e.stages } : {}), tag: !!e.d?.tag, duration: e.d?.duration ?? null, finished: e.d?.finished_at ? Date.parse(e.d.finished_at) / 1000 : null }
      })(),
      id: x.id,
      name: `#${x.id}`,
      title: x.name || '',
      state: PIPE_STATE(x.status),
      branch: x.ref,
      sha: x.sha,
      event: x.source,
      at: Date.parse(x.created_at) / 1000,
      url: x.web_url,
      ...(extra.has(x.id) ? {} : { by: x.user?.username || '', duration: ['success', 'failed', 'canceled'].includes(x.status) ? secs(x.created_at, x.updated_at) : null })
    }))
    .map((it) => ({ ...it, by: it.by || '', duration: it.duration ?? null }))
}

async function pipelines(repo, { branch, sha, all, light, fresh, cacheOnly = false, surfaceId = null, _afterActionSeq = 0, _fromWatch = false, _watch = null } = {}) {
  const startClearGen = cacheClearGen
  if (!all || sha) {
    const { w, via } = await pipeTarget(repo)
    const b = all ? null : branch ? req(branch, 'branch') : (await headInfo(repo)).branch
    const n = all ? 50 : 20
    const details = Boolean(all && !light)
    const ctx = details && (w.kind === 'gitlab' || w.kind === 'bitbucket') ? await ctxFor(w, null, via, repo) : null
    const items = await fetchPipelinesRows(w, via, repo, { b, sha, n, details, ctx, startClearGen })
    if (cacheClearGen !== startClearGen) throw clearedError()
    return { ...pipeShell(w, b), items }
  }
  const { w, via, ctx } = await pipeTargetAndCtx(repo, true, !light, !(cacheOnly && !fresh))
  if (cacheClearGen !== startClearGen) throw clearedError()
  const repoLocator = toLocator(repo)
  const watchKey = `${execKey()}|${repo}`
  if (cacheOnly && !fresh && (!w || !via)) {
    return {
      ...(w ? pipeShell(w, null) : { kind: null, host: null, branch: null, web: null }),
      items: null,
      cache: { at: null, interval: w ? pipeIntervalFor(w.kind, null, watchKey) : 15_000, failed: false, fromCache: false, stored: false },
      holds: w ? pipeHoldsFor(w.host) : []
    }
  }
  if (!_fromWatch && !cacheOnly && !light && w.kind === 'github' && ctx?.via === 'cli' && ctx.who) {
    const prevWho = pipeRepoMeta.get(watchKey)?.who ?? null
    if (prevWho !== ctx.who) toolMemo.delete(hostKey(`watch-gh-user|${serviceHost(w.host)}`))
  }
  recordPipeRepo(w.host, repoLocator, ctx?.who || null)
  if (ctx?.exec && ctx?.host && ctx?.who && cacheClearGen === startClearGen) recordLoginExec(ctx, startClearGen)
  const base = pipeShell(w, null)
  const wrapAnswer = (rows, { at, failed, fromCache, stored }) => ({
    ...base,
    items: rows,
    cache: { at, interval: pipeIntervalFor(w.kind, rows, watchKey), failed: Boolean(failed), fromCache: Boolean(fromCache), stored: Boolean(stored) },
    holds: pipeHoldsFor(w.host)
  })
  if (!ctx || cacheOff() || !cache) {
    if (cacheOnly && !fresh) return wrapAnswer(null, { at: null, failed: false, fromCache: false, stored: false })
    const shouldStop =
      _fromWatch && _watch
        ? () => {
            if (stopped) return true
            if (!ownsWatch(_watch)) return true
            pruneWatchSurfaces(_watch)
            return _watch.surfaces.size === 0
          }
        : null
    let rows
    try {
      rows = await fetchPipelinesRows(w, via, repo, { b: null, sha: null, n: 50, details: !light, ctx, shouldStop, startClearGen })
    } catch (e) {
      normalizePipeCliErr(via, e)
      if (e?.status === 401 || (e?.status === 403 && !isLimitError(e))) {
        clearPipeRunningForWatchKey(watchKey)
      }
      throw e
    }
    if (cacheClearGen !== startClearGen) throw clearedError()
    if (shouldStop?.()) throw Object.assign(new Error('watch cancelled'), { watchCancelled: true })
    const tNow = now()
    const runCnt = rows.filter((r) => isPipeRunning(r?.state)).length
    const activeWatch = _watch || pipeWatches.get(watchKey) || null
    const prevSig = activeWatch?.lastSig ?? pipeRepoMeta.get(watchKey)?.sig ?? null
    const hasWatchers = Boolean(activeWatch && ownsWatch(activeWatch) && (pruneWatchSurfaces(activeWatch), activeWatch.surfaces.size > 0))
    const sig = !light ? pipeWatchSig(rows, prevSig) : null
    const knownSurface = !light && !_fromWatch && surfaceId ? String(surfaceId) : null
    syncPipeWatchState(watchKey, {
      exec: execKey(),
      kind: w.kind,
      host: serviceHost(w.host),
      rawHost: w.host,
      protocol: w.protocol,
      projectPath: w.path,
      via: ctx?.via || via || null,
      cacheKey: null,
      who: ctx?.who || null,
      hasRunning: runCnt > 0,
      at: null,
      ...(sig !== null ? { sig } : {}),
      ...(knownSurface ? { knownSurface } : {})
    })
    if (!light && !stopped && hasWatchers && (prevSig !== null ? sig.text !== prevSig.text : _fromWatch)) {
      ORCA?.panels?.post?.('pipelines.changed', { repo: repoLocator })
    }
    return wrapAnswer(rows, { at: tNow, failed: false, fromCache: false, stored: false })
  }
  const key = cacheKey({ exec: ctx.exec, host: ctx.host, who: ctx.who, kind: 'pipes', id: w.path })
  const noteMeta = (rows, at, perCycle) => {
    const runCnt = Array.isArray(rows) ? rows.filter((r) => isPipeRunning(r?.state)).length : 0
    syncPipeWatchState(watchKey, { exec: ctx.exec, kind: w.kind, host: serviceHost(w.host), rawHost: w.host, protocol: w.protocol, projectPath: w.path, via: ctx.via, cacheKey: key, who: ctx.who, hasRunning: runCnt > 0, at, perCycle })
  }
  const syncAcceptedFromCache = (perCycleSeq, perCycleVal) => {
    if (stopped || !cache || cacheClearGen !== startClearGen) return
    const cur = cache.get(key)
    if (cur && cur.value?.full === true && Array.isArray(cur.value.rows)) {
      const pc = perCycleSeq && perCycleSeq === latestPipeFetchSeq.get(key) ? perCycleVal : 0
      noteMeta(cur.value.rows, cur.at, pc)
    }
  }
  const prefix = loginPrefix(ctx)
  if (hostBlocked(ctx)) {
    cache.delete(key)
    clearPipeRunningForCacheKey(key)
    if (!fresh || _fromWatch) {
      const blk = getBlockedInfo(ctx)
      throw Object.assign(new GitError(blk?.message || `Sign-in error for ${w.host} (HTTP 401)`), { status: 401, pipeCacheKey: key })
    }
  }
  const heldUntil = budget.holdUntil(ctx.host, 'host')
  if (heldUntil > now()) {
    if (_fromWatch) throw new HoldError(ctx.host, heldUntil, 'host')
    const entry = cache.get(key)
    const valid = entry !== null && Array.isArray(entry.value?.rows) && (light || entry.value?.full === true)
    if (valid) {
      noteMeta(entry.value.rows, entry.at, 0)
      return wrapAnswer(entry.value.rows, { at: entry.at, failed: entry.failed, fromCache: true, stored: true })
    }
    throw new HoldError(ctx.host, heldUntil, 'host')
  }
  if (light) {
    if (!fresh) {
      const entry = cache.get(key)
      if (entry !== null && Array.isArray(entry.value?.rows)) {
        noteMeta(entry.value.rows, entry.at, 0)
        return wrapAnswer(entry.value.rows, { at: entry.at, failed: entry.failed, fromCache: true, stored: true })
      }
      if (cacheOnly) return wrapAnswer(null, { at: null, failed: false, fromCache: false, stored: false })
    }
    const startBlockCount = loginBlockCounter(ctx)
    try {
      const rows = await fetchPipelinesRows(w, via, repo, { b: null, sha: null, n: 50, details: false, ctx, startBlockCount, startClearGen })
      if (cacheClearGen !== startClearGen) throw clearedError()
      if (hostBlocked(ctx) || loginBlockCounter(ctx) !== startBlockCount) {
        const blk = getBlockedInfo(ctx)
        throw Object.assign(new GitError(blk?.message || `Sign-in error for ${w.host} (HTTP 401)`), { status: 401, pipeCacheKey: key })
      }
      if (ctx.via === 'cli' && !(await cliIdentityStillMatches(ctx))) {
        throw Object.assign(new GitError(`command-line account changed for ${ctx.host}`), { cliAccountSwitched: true })
      }
      if (cacheClearGen !== startClearGen) throw clearedError()
      return wrapAnswer(rows, { at: now(), failed: false, fromCache: false, stored: false })
    } catch (e) {
      normalizePipeCliErr(via, e)
      if (e?.status === 401 || (e?.status === 403 && !isLimitError(e))) {
        e.pipeCacheKey = key
        pipeOnError(key, repoLocator, ctx)(key, e)
      }
      throw e
    }
  }
  const existing = cache.get(key)
  if (existing && existing.value?.full !== true) cache.delete(key)
  if (cacheOnly && !fresh) {
    if (existing && existing.value?.full === true && Array.isArray(existing.value.rows)) {
      noteMeta(existing.value.rows, existing.at, 0)
      return wrapAnswer(existing.value.rows, { at: existing.at, failed: existing.failed, fromCache: true, stored: true })
    }
    return wrapAnswer(null, { at: null, failed: false, fromCache: false, stored: false })
  }
  if (fresh && _afterActionSeq > 0) {
    let cur
    while ((cur = forcedPipesInFlight.get(key)) && cur.seq < _afterActionSeq) {
      await cur.promise.catch(() => {})
    }
  }
  const isUserCall = !_fromWatch && !budget.isBackground()
  for (let attempt = 0; attempt < 2; attempt++) {
    const hadCached = cache.get(key) !== null
    const watchJoinsInFlight = Boolean(_fromWatch && cache.inFlight(key))
    const useForce = Boolean(fresh && !watchJoinsInFlight)
    const joinedActive = watchJoinsInFlight ? activePipeJob.get(key) || forcedPipesInFlight.get(key) || null : null
    const startBlockCount = loginBlockCounter(ctx)
    let fetchErr = null
    let myFetchSeq = 0
    let myJob = null
    let myEtagOut = null
    let myRowsJson = null
    let forcedEntry = null
    let sharedForced = null
    if (useForce) {
      sharedForced = forcedPipesInFlight.get(key) || null
      if (!sharedForced) {
        forcedEntry = { seq: ++forceFetchSeq, promise: null, err: null, fromBackground: !isUserCall, hasUserCaller: isUserCall }
        forcedPipesInFlight.set(key, forcedEntry)
        sharedForced = forcedEntry
      } else if (isUserCall) {
        sharedForced.hasUserCaller = true
      }
    }
    const shouldStop =
      _fromWatch && _watch
        ? () => {
            if (stopped) return true
            if (sharedForced?.hasUserCaller) return false
            if (!ownsWatch(_watch)) return true
            pruneWatchSurfaces(_watch)
            return _watch.surfaces.size === 0
          }
        : null
    const commitPendingEtag = () => {
      const pend = myEtagOut?.pending
      if (!pend || pend.committed || stopped || !cache) return
      if (cacheClearGen !== startClearGen || (pend.startClearGen !== undefined && cacheClearGen !== pend.startClearGen)) return
      if (!myFetchSeq || myFetchSeq !== latestPipeFetchSeq.get(key)) return
      if (myJob?.err) return
      if (hostBlocked(ctx) || loginBlockCounter(ctx) !== pend.startBlockCount) return
      if (cache.gen !== pend.gen) return
      const cur = cache.get(key)
      if (!cur || cur.failed || cur.value?.full !== true) return
      if (myRowsJson !== null && JSON.stringify(cur.value.rows) !== myRowsJson) return
      pend.committed = true
      cache.set(pend.ek, pend.value, { at: now(), gen: pend.gen })
    }
    const shouldRetryUserFromBg = (err) =>
      attempt === 0 &&
      fresh &&
      isUserCall &&
      sharedForced &&
      sharedForced !== forcedEntry &&
      sharedForced.fromBackground &&
      (err instanceof BudgetError ||
        err?.watchCancelled ||
        (err instanceof HoldError && budget.holdUntil(ctx.host, 'host') <= now()))
    const runFetch = async () => {
      const stats = { reqs: 0 }
      const fetchStartBlockCount = loginBlockCounter(ctx)
      myFetchSeq = ++pipeFetchSeq
      latestPipeFetchSeq.set(key, myFetchSeq)
      myJob = { seq: myFetchSeq, err: null, perCycle: 0 }
      myEtagOut = { pending: null }
      myRowsJson = null
      activePipeJob.set(key, myJob)
      try {
        if (cacheClearGen !== startClearGen) throw clearedError()
        const rows = await fetchPipelinesRows(w, via, repo, { b: null, sha: null, n: 50, details: true, ctx, stats, shouldStop, etagOut: myEtagOut, startBlockCount: fetchStartBlockCount, startClearGen })
        if (cacheClearGen !== startClearGen) throw clearedError()
        if (shouldStop?.()) throw Object.assign(new Error('watch cancelled'), { watchCancelled: true })
        if (hostBlocked(ctx) || loginBlockCounter(ctx) !== fetchStartBlockCount) {
          const blk = getBlockedInfo(ctx)
          throw Object.assign(new GitError(blk?.message || `Sign-in error for ${w.host} (HTTP 401)`), { status: 401, pipeCacheKey: key })
        }
        if (ctx.via === 'cli' && !(await cliIdentityStillMatches(ctx))) {
          throw Object.assign(new GitError(`command-line account changed for ${ctx.host}`), { cliAccountSwitched: true })
        }
        if (cacheClearGen !== startClearGen) throw clearedError()
        if (hostBlocked(ctx) || loginBlockCounter(ctx) !== fetchStartBlockCount) {
          const blk = getBlockedInfo(ctx)
          throw Object.assign(new GitError(blk?.message || `Sign-in error for ${w.host} (HTTP 401)`), { status: 401, pipeCacheKey: key })
        }
        const runCnt = rows.filter((r) => isPipeRunning(r?.state)).length
        myJob.perCycle = w.kind === 'bitbucket' ? (hadCached && stats.reqs > 0 ? stats.reqs : Math.max(1, 1 + runCnt)) : 0
        myRowsJson = JSON.stringify(rows)
        return { rows, full: true }
      } catch (e) {
        normalizePipeCliErr(via, e)
        fetchErr = e
        myJob.err = e
        if (sharedForced) sharedForced.err = e
        if (e?.cacheCleared) throw e
        if (e?.watchCancelled) {
          if (myFetchSeq === latestPipeFetchSeq.get(key)) {
            const prev = cache.get(key)
            if (prev && !prev.failed) cache.set(key, prev.value, { at: prev.at, failed: false })
          }
          throw e
        }
        if (e?.status === 401) {
          e.pipeCacheKey = key
          if (!hostBlocked(ctx)) blockHost(ctx, e.message)
          clearPipeRunningForCacheKey(key)
          notifyPipeBlocked(ctx, repoLocator)
        } else if (e?.status === 403 && !isLimitError(e)) {
          e.pipeCacheKey = key
        }
        if (isLimitError(e) && e?.status === 403) {
          throw Object.assign(new GitError(e.message), { resetAt: e.resetAt, isLimit: true, httpStatus: 403 })
        }
        throw e
      } finally {
        if (activePipeJob.get(key) === myJob) activePipeJob.delete(key)
      }
    }
    const wrappedFetch = hadCached && !useForce ? () => budget.background(runFetch) : runFetch
    const onAccepted = (rows) => {
      if (cacheClearGen !== startClearGen) return
      commitPendingEtag()
      const cur = cache?.get(key)
      noteMeta(rows, cur?.at ?? now(), myFetchSeq && myFetchSeq === latestPipeFetchSeq.get(key) ? myJob?.perCycle || 0 : 0)
    }
    const readP = cache.read(key, wrappedFetch, {
      maxAge: PIPE_MAX_AGE,
      force: useForce,
      onChange: hadCached ? pipeOnChange(key, repoLocator, w.host, onAccepted) : undefined,
      onError: pipeOnError(key, repoLocator, ctx)
    })
    if (forcedEntry) forcedEntry.promise = readP.catch(() => {})
    try {
      const res = await readP
      if (fetchErr?.cacheCleared || cacheClearGen !== startClearGen) throw fetchErr?.cacheCleared ? fetchErr : clearedError()
      if (watchJoinsInFlight) {
        if (res.refresh) await trackPipeRefresh(res.refresh)
        if (cacheClearGen !== startClearGen) throw clearedError()
        const joinedErr = joinedActive?.err || null
        if (
          joinedErr &&
          (joinedErr instanceof BudgetError ||
            joinedErr instanceof HoldError ||
            joinedErr?.status === 401 ||
            (joinedErr?.status === 403 && !isLimitError(joinedErr)) ||
            joinedErr?.cliAccountSwitched ||
            joinedErr?.watchCancelled ||
            joinedErr?.cacheCleared)
        ) {
          throw joinedErr
        }
        if (hostBlocked(ctx) || loginBlockCounter(ctx) !== startBlockCount) {
          const blk = getBlockedInfo(ctx)
          throw Object.assign(new GitError(blk?.message || `Sign-in error for ${w.host} (HTTP 401)`), { status: 401, pipeCacheKey: key })
        }
        syncAcceptedFromCache(0, 0)
        const cur = cache.get(key)
        if (cur && cur.value?.full === true && Array.isArray(cur.value.rows)) {
          return wrapAnswer(cur.value.rows, { at: cur.at, failed: cur.failed, fromCache: false, stored: true })
        }
        return wrapAnswer(res.value.rows, { at: res.at, failed: res.failed, fromCache: res.fromCache, stored: false })
      }
      if (res.refresh) {
        const refreshP = Promise.resolve(res.refresh).finally(() => {
          commitPendingEtag()
          syncAcceptedFromCache(myFetchSeq, myJob?.perCycle || 0)
        })
        trackPipeRefresh(refreshP)
      }
      const effErr = fetchErr || sharedForced?.err || null
      if (effErr?.cacheCleared || cacheClearGen !== startClearGen) throw effErr?.cacheCleared ? effErr : clearedError()
      if (effErr?.cliAccountSwitched) throw effErr
      if (hostBlocked(ctx) || loginBlockCounter(ctx) !== startBlockCount) {
        const blk = getBlockedInfo(ctx)
        throw Object.assign(new GitError(blk?.message || `Sign-in error for ${w.host} (HTTP 401)`), { status: 401, pipeCacheKey: key })
      }
      if (ctx.via === 'cli' && useForce && !(await cliIdentityStillMatches(ctx))) {
        throw Object.assign(new GitError(`command-line account changed for ${ctx.host}`), { cliAccountSwitched: true })
      }
      if (cacheClearGen !== startClearGen) throw clearedError()
      if (shouldRetryUserFromBg(sharedForced?.err)) {
        if (forcedPipesInFlight.get(key) === sharedForced) forcedPipesInFlight.delete(key)
        continue
      }
      if (_fromWatch && (effErr instanceof BudgetError || effErr instanceof HoldError || effErr?.watchCancelled)) throw effErr
      if (!res.refresh) {
        commitPendingEtag()
        syncAcceptedFromCache(myFetchSeq, myJob?.perCycle || 0)
      } else {
        noteMeta(res.value.rows, res.at, 0)
      }
      return wrapAnswer(res.value.rows, { at: res.at, failed: res.failed, fromCache: res.fromCache, stored: cache.get(key) !== null })
    } catch (e) {
      if (shouldRetryUserFromBg(e || sharedForced?.err)) {
        if (forcedPipesInFlight.get(key) === sharedForced) forcedPipesInFlight.delete(key)
        continue
      }
      if (fetchErr && isLimitError(fetchErr) && e?.httpStatus === 403) throw fetchErr
      throw e
    } finally {
      if (forcedEntry && forcedPipesInFlight.get(key) === forcedEntry) forcedPipesInFlight.delete(key)
    }
  }
}

/** Jobs of one pipeline, in stage order. */
async function pipelineJobs(repo, { id }) {
  const { w, via } = await pipeTarget(repo)
  if (w.kind === 'bitbucket') return bitbucketSteps(w, repo, id)
  id = pipeId(id)
  if (w.kind === 'github') {
    const r = await forgeCall(w, via, 'GET', `/repos/${w.path}/actions/runs/${id}/jobs?per_page=100`, null, repo)
    return (r?.jobs || []).map((j) => ({
      id: j.id,
      name: j.name,
      stage: j.workflow_name || 'jobs',
      state: PIPE_STATE(j.status, j.status === 'completed' ? j.conclusion : j.status),
      duration: secs(j.started_at, j.completed_at),
      url: j.html_url,
      steps: (j.steps || []).map((s) => ({ name: s.name, state: PIPE_STATE(s.status, s.status === 'completed' ? s.conclusion : s.status) }))
    }))
  }
  const list = await forgeCall(w, via, 'GET', `/projects/${projectPath(w.path)}/pipelines/${id}/jobs?per_page=100&include_retried=false`, null, repo)
  return (Array.isArray(list) ? list : [])
    .map((j) => ({ id: j.id, name: j.name, stage: j.stage, state: PIPE_STATE(j.status), duration: j.duration ? Math.round(j.duration) : null, url: j.web_url, allowFailure: !!j.allow_failure }))
    .sort((a, b) => a.id - b.id)
}

/** The log of one job (last 400 KB), with ANSI colour codes removed. */
async function jobLog(repo, { id }) {
  const { w, via } = await pipeTarget(repo)
  if (w.kind === 'bitbucket') return bitbucketStepLog(w, repo, id)
  id = pipeId(id)
  const apiPath = w.kind === 'github' ? `/repos/${w.path}/actions/jobs/${id}/logs` : `/projects/${projectPath(w.path)}/jobs/${id}/trace`
  let text
  if (via === 'cli') {
    // logs are full of colour codes, which gh refuses to print unless told to (older gh lacks the flag)
    const base = ['api', '--hostname', w.host, apiPath.slice(1)]
    let r = await forgeCli(w.host, w.kind === 'github' ? 'gh' : 'glab', w.kind === 'github' ? [...base, '--allow-escape-sequences'] : base, { cwd: repo, timeout: 60_000 })
    if (r.code !== 0 && w.kind === 'github' && /unknown flag/i.test(r.stderr)) r = await forgeCli(w.host, 'gh', base, { cwd: repo, timeout: 60_000 })
    if (r.code !== 0) throw new GitError((r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n') || 'could not read the job log')
    text = r.stdout
  } else text = await forgeApi(w, 'GET', apiPath, { raw: true, accept: 'text/plain', cwd: repo })
  text = String(text || '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r(?!\n)/g, '\n')
    .replace(/section_(start|end):\d+:[\w.-]+\n?/g, '') // GitLab collapsible section markers
  const max = 400_000
  return { log: text.length > max ? text.slice(-max) : text, truncated: text.length > max }
}

/** Retry / re-run failed / cancel a pipeline, or retry one job. */
async function pipelineAct(repo, { id, action, job }) {
  const { w, via } = await pipeTarget(repo)
  if (w.kind === 'bitbucket') return bitbucketPipelineAct(w, repo, id, action)
  const gh = w.kind === 'github'
  const pid = id != null ? pipeId(id) : null
  const jid = job != null ? pipeId(job) : null
  const P = gh ? `/repos/${w.path}/actions` : `/projects/${projectPath(w.path)}`
  const route = {
    retry: gh ? `${P}/runs/${pid}/rerun` : `${P}/pipelines/${pid}/retry`,
    retryFailed: gh ? `${P}/runs/${pid}/rerun-failed-jobs` : `${P}/pipelines/${pid}/retry`,
    cancel: gh ? `${P}/runs/${pid}/cancel` : `${P}/pipelines/${pid}/cancel`,
    retryJob: gh ? `${P}/jobs/${jid}/rerun` : `${P}/jobs/${jid}/retry`
  }[action]
  if (!route || (action === 'retryJob' ? !jid : !pid)) throw new GitError('unknown pipeline action')
  await forgeCall(w, via, 'POST', route, gh ? {} : null, repo)
  shortMemo.clear()
  schedulePipesRefresh(repo, w, via, pid)
  return { ok: true }
}

/** GitHub: add assignees and request reviewers on a new PR. Returns a warning text, or ''. */
async function githubAddPeople(w, via, number, assignees, reviewers, cwd) {
  const bad = []
  if (assignees.length)
    await forgeCall(w, via, 'POST', `/repos/${w.path}/issues/${number}/assignees`, { assignees: assignees.map((a) => a.username) }, cwd).catch((e) => bad.push(`assignees (${e.message})`))
  const others = reviewers.filter((r) => r.username) // GitHub refuses the PR author as reviewer
  if (others.length)
    await forgeCall(w, via, 'POST', `/repos/${w.path}/pulls/${number}/requested_reviewers`, { reviewers: others.map((r) => r.username) }, cwd).catch((e) => bad.push(`reviewers (${e.message})`))
  return bad.length ? `Created, but GitHub did not accept the ${bad.join(' and ')}` : ''
}

/** Create the merge request with the REST API and the saved Git login. */
/** The item the pull request tab shows for one GitHub pull request, from the REST list. */
const githubPullItem = (h, via, me) => (p) => ({
  state: p.merged_at ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
  provider: 'github',
  host: h.host,
  protocol: h.protocol,
  via,
  me,
  url: p.html_url,
  number: p.number,
  title: p.title,
  repo: p.base?.repo?.full_name || '',
  author: p.user?.login || '',
  source: p.head?.ref,
  target: p.base?.ref,
  updated: Date.parse(p.updated_at) / 1000,
  created: Date.parse(p.created_at) / 1000 || 0,
  draft: !!p.draft,
  labels: (p.labels || []).map((l) => l.name).filter(Boolean),
  comments: null,
  noAssignee: Array.isArray(p.assignees) ? !p.assignees.length : undefined
})

/** The branch the remote's HEAD names here, else main, else master; null when none of them is known locally. */
async function defaultBranchOf(repo, remote) {
  const prefix = `refs/remotes/${remote}/`
  const head = (await git(repo, ['symbolic-ref', '-q', prefix + 'HEAD'], { okCodes: [0, 1] })).trim()
  const named = head.slice(prefix.length)
  if (head.startsWith(prefix) && (await git(repo, ['rev-parse', '--verify', '-q', prefix + named], { okCodes: [0, 1] })).trim()) return named // it may name a branch that is gone
  for (const b of ['main', 'master']) if ((await git(repo, ['rev-parse', '--verify', '-q', prefix + b], { okCodes: [0, 1] })).trim()) return b
  return null
}

/**
 * The open merge requests whose source is this branch (and target, when given), newest first, in
 * the shape of the merge request tab's items. Rejects when the service cannot be asked.
 */
async function openMrsFor(repo, where, via, source, { target } = {}) {
  const enc = encodeURIComponent
  const get = (p) => forgeCall(where, via, 'GET', p, undefined, repo)
  const bb = (v) => String(v).replace(/["\\]/g, '\\$&') // inside a Bitbucket query string
  // shortcut: first page only (100, Bitbucket 50) of one source branch's open merge requests, follow the next link if a repository ever exceeds it
  const query =
    where.kind === 'github'
      ? `/repos/${where.path}/pulls?state=open&head=${enc(`${where.path.split('/')[0]}:${source}`)}&per_page=100${target ? `&base=${enc(target)}` : ''}`
      : where.kind === 'bitbucket'
        ? `/repositories/${where.path}/pullrequests?pagelen=50&q=${enc(`source.branch.name="${bb(source)}" AND state="OPEN"${target ? ` AND destination.branch.name="${bb(target)}"` : ''}`)}&${BB_FIELDS}`
        : `/projects/${projectPath(where.path)}/merge_requests?state=opened&source_branch=${enc(source)}&per_page=100${target ? `&target_branch=${enc(target)}` : ''}`
  // who is signed in only marks the person's own; it is waited for a moment, then left out
  const meP = get('/user').catch(() => null)
  const soon = () => Promise.race([meP, sleep(3000).then(() => null)])
  const list = await get(query).then((r) => r, (e) => soon().then(() => Promise.reject(e)))
  const me = await soon()
  const rows = where.kind === 'bitbucket' ? list?.values : list
  if (!Array.isArray(rows)) throw new GitError(`${where.host} answered without a list`)
  // the query matches the branch's name only: a request from a fork with a branch of that name is not this branch's
  const ours = (r) =>
    where.kind === 'bitbucket'
      ? r.source?.repository === undefined || r.source.repository?.full_name?.toLowerCase() === where.path.toLowerCase()
      : where.kind !== 'gitlab' || r.source_project_id === undefined || r.source_project_id === (r.target_project_id ?? r.project_id)
  const item =
    where.kind === 'github' ? githubPullItem(where, via, me?.login || '') : where.kind === 'bitbucket' ? bitbucketItem(where, via, me?.uuid ? me : null) : gitlabItem(where, via, me?.username || '')
  return rows
    .filter(ours)
    .map(item)
    .map((it) => ({ ...it, roles: it.me && it.author === it.me ? ['repo', 'mine'] : ['repo'] }))
    .sort((a, b) => b.created - a.created)
}

const LOOKUP_MS = 20_000
/**
 * What the branch row needs: whether the checked-out branch can have a merge request, the default
 * branch, and its open merge requests. Finding the sign-in and asking the service share 20 seconds;
 * when they run out or fail the answer has no items and `failed`, never an error.
 */
async function mrBranch(repo) {
  shortMemo.delete(hostKey('head|' + repo)) // a checkout a moment ago must show
  const { branch } = await headInfo(repo)
  const no = { eligible: false, kind: null, branch, source: null, defaultBranch: null, items: [], failed: false }
  if (!branch) return no
  const { remote, name: source, defaultBranch } = await publishedAt(repo, branch)
  if (!remote) return no
  const where = await remoteWhere(repo, remote)
  if (!where || source === defaultBranch) return { ...no, kind: where?.kind || null, source, defaultBranch }
  let timer
  let noLogin = false // not signed in is no reason to ask again soon
  const found = viaFor(where, repo)
    .then((via) => (via ? openMrsFor(repo, where, via, source) : ((noLogin = true), null)))
    .catch(() => null)
  const items = await Promise.race([found, new Promise((res) => (timer = setTimeout(res, LOOKUP_MS, null)))])
  clearTimeout(timer)
  return { eligible: true, kind: where.kind, project: `${where.host}/${where.path}`, branch, source, defaultBranch, items: items || [], failed: !items, noLogin }
}

async function mrCreateApi(repo, info, { title, body, draft, assignees = [], reviewers = [], removeSource, squash }) {
  if (info.kind === 'bitbucket') {
    // Bitbucket refuses the author as a reviewer
    const me = reviewers.length ? await bitbucketUser(info, repo).catch(() => null) : null
    const rv = reviewers.filter((r) => BB_UUID.test(String(r.id)) && r.id !== me?.uuid).map((r) => ({ uuid: r.id }))
    const pr = await forgeApi(info, 'POST', `/repositories/${info.path}/pullrequests`, {
      cwd: repo,
      body: { title, description: body, source: { branch: { name: info.remoteSource } }, destination: { branch: { name: info.target } }, ...(rv.length ? { reviewers: rv } : {}), ...(draft ? { draft: true } : {}), ...(removeSource !== undefined ? { close_source_branch: !!removeSource } : {}) }
    })
    return { created: true, url: pr?.links?.html?.href || `${info.web}/pull-requests/${pr?.id}`, number: pr?.id }
  }
  if (info.kind === 'github') {
    const base = `/repos/${info.path}/pulls`
    try {
      const pr = await forgeApi(info, 'POST', base, { cwd: repo, body: { title, body, head: info.remoteSource, base: info.target, draft: !!draft } })
      const warn = await githubAddPeople(info, 'git', pr.number, assignees, reviewers, repo)
      return { created: true, url: pr.html_url, number: pr.number, ...(warn ? { warning: warn } : {}) }
    } catch (e) {
      if (e.status !== 422 || !/already exists/i.test(e.message)) throw e
      const [pr] = await openMrsFor(repo, info, 'git', info.remoteSource, { target: info.target })
      if (!pr) throw e
      return { created: false, exists: true, url: pr.url, number: pr.number }
    }
  }
  const base = `/projects/${projectPath(info.path)}/merge_requests`
  try {
    const t = draft && !/^(draft:|\[draft\])/i.test(title) ? `Draft: ${title}` : title
    const mr = await forgeApi(info, 'POST', base, {
      cwd: repo,
      body: {
        source_branch: info.remoteSource,
        target_branch: info.target,
        title: t,
        description: body,
        ...(assignees.length ? { assignee_ids: assignees.map((a) => a.id) } : {}),
        ...(reviewers.length ? { reviewer_ids: reviewers.map((r) => r.id) } : {}),
        ...(removeSource !== undefined ? { remove_source_branch: !!removeSource } : {}),
        ...(squash !== undefined ? { squash: !!squash } : {})
      }
    })
    // read back what GitLab kept: an option it did not take is set again on the new merge request
    const want = { ...(removeSource !== undefined ? { remove_source_branch: !!removeSource } : {}), ...(squash !== undefined ? { squash: !!squash } : {}) }
    const differs = (removeSource !== undefined && !!mr.force_remove_source_branch !== !!removeSource) || (squash !== undefined && !!mr.squash !== !!squash)
    if (differs && mr.iid) await forgeApi(info, 'PUT', `${base}/${mr.iid}`, { cwd: repo, body: want }).catch(() => null)
    return { created: true, url: mr.web_url, number: mr.iid }
  } catch (e) {
    if (e.status !== 409 && !/already exists/i.test(e.message)) throw e
    const [mr] = await openMrsFor(repo, info, 'git', info.remoteSource, { target: info.target })
    if (!mr) throw e
    return { created: false, exists: true, url: mr.url, number: mr.number }
  }
}

/**
 * Push the branch if needed, then either
 * - web: open the service's prefilled "new merge request" page in the browser, or
 * - direct: create it with the service's CLI (gh / glab) when signed in, else with the saved Git login.
 */
async function mrCreate(repo, { target, source, title, body, draft, web, assignees, reviewers, removeSource, squash }) {
  assignees = cleanPeople(assignees)
  reviewers = cleanPeople(reviewers)
  removeSource = removeSource === undefined ? undefined : !!removeSource
  squash = squash === undefined ? undefined : !!squash
  const extra = { assignees, reviewers, removeSource, squash }
  const info = await mrInfo(repo, req(target, 'target branch'), source)
  if (info.remoteSource === info.target) throw new GitError('Pick a different branch to merge into')
  title = String(title || '').trim()
  body = String(body || '')
  const via = info.tools.via
  if (!web && !via) throw new GitError(`${info.tools.cli} is not set up and Git has no saved login for ${info.host}. Use "Open link" to create it on the web page.`)
  if (!web && !title) throw new GitError('A title is required')
  // -u where a plain `git push` would not reach this branch afterwards (see publishedAt)
  if (info.needsPush) await git(repo, ['push', ...(info.setUpstream ? ['-u'] : []), info.remote, `${info.source}:${info.remoteSource}`], net)
  if (web) {
    const url = mrWebUrl(info, { title, body, ...extra })
    return { url, opened: await openInBrowser(url), pushed: info.needsPush }
  }
  if (via === 'git') return { ...(await mrCreateApi(repo, info, { title, body, draft, ...extra })), pushed: info.needsPush, via }
  // gh and glab find the repository from the folder they start in; one on a remote host has no folder here
  const repoFlag = currentHost() ? ['--repo', `${info.host}/${info.path}`] : []
  const r =
    info.kind === 'github'
      ? await forgeCli(info.host, 'gh', ['pr', 'create', ...repoFlag, '--base', info.target, '--head', info.remoteSource, '--title', title, '--body', body, ...(draft ? ['--draft'] : []), ...(assignees.length ? ['--assignee', assignees.map((a) => a.username).join(',')] : []), ...(reviewers.length ? ['--reviewer', reviewers.map((r) => r.username).join(',')] : [])], { cwd: repo, timeout: 90_000 })
      : await forgeCli(info.host, 'glab', ['mr', 'create', ...repoFlag, '--source-branch', info.remoteSource, '--target-branch', info.target, '--title', title, '--description', body, '--yes', ...(draft ? ['--draft'] : []), ...(assignees.length ? ['--assignee', assignees.map((a) => a.username).join(',')] : []), ...(reviewers.length ? ['--reviewer', reviewers.map((r) => r.username).join(',')] : []), ...(removeSource ? ['--remove-source-branch'] : []), ...(squash ? ['--squash-before-merge'] : [])], { cwd: repo, timeout: 90_000 })
  const all = r.stdout + '\n' + r.stderr
  const url = all.match(/https?:\/\/\S+\/(?:pull|merge_requests)\/\d+/)?.[0]
  const number = url ? +url.match(/(\d+)$/)[1] : undefined
  if (r.code === 0 && url) return { created: true, url, number, pushed: info.needsPush, via }
  if (url && /already exists/i.test(all)) return { created: false, exists: true, url, number, pushed: info.needsPush, via }
  throw new GitError(all.trim().split('\n').slice(-4).join('\n') || `${info.tools.cli} could not create it`)
}

/**
 * Bitbucket's sign-in: Git asks once for the user name and an API token (its own prompt, or Git
 * Credential Manager's window) and keeps them with its credential helper. A script file, not a
 * one-liner: the terminal may be PowerShell (whose pipe can add a BOM) or cmd (whose pipe adds
 * spaces to each line), and either would save the login under a wrong host name.
 */
/**
 * Save a Bitbucket user name and API token in Git, run in a terminal. replace: first forget the login
 * Git keeps for the host (an OAuth token from Git Credential Manager that cannot read pull requests,
 * say), and make Git Credential Manager ask for a user name and password instead of signing in with
 * OAuth again (credential.https://<host>.provider = generic, set only when it is the helper).
 */
function bitbucketLoginCommand(host, { replace = false } = {}) {
  const dir = path.join(os.tmpdir(), 'git-control')
  mkdirSync(dir, { recursive: true })
  const say = 'Git asks for your Bitbucket user name, then the password: paste the API token. Then press Check again in Git Control.'
  const name = replace ? 'bitbucket-relogin' : 'bitbucket-login'
  if (process.platform === 'win32') {
    const file = path.join(dir, `${name}.ps1`)
    const input = `"protocol=https\`nhost=${host}\`n"`
    const lines = [`$OutputEncoding = New-Object System.Text.UTF8Encoding $false`]
    if (replace)
      lines.push(
        `if ((git config --get-all credential.helper) -match 'manager') { git config --global credential.https://${host}.provider generic }`,
        `${input} | git credential reject`,
        `Write-Host 'The old saved login for ${host} was removed.'`
      )
    lines.push(`Write-Host '${say}'`, `${input} | git credential fill | git credential approve`, `if ($LASTEXITCODE -eq 0) { Write-Host 'Saved.' }`, '')
    writeFileSync(file, lines.join('\r\n'))
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${file}"`
  }
  const file = path.join(dir, `${name}.sh`)
  const input = `printf 'protocol=https\\nhost=%s\\n\\n' '${host}'`
  const lines = []
  if (replace)
    lines.push(
      `if git config --get-all credential.helper | grep -q manager; then git config --global 'credential.https://${host}.provider' generic; fi`,
      `${input} | git credential reject`,
      `echo 'The old saved login for ${host} was removed.'`
    )
  lines.push(`echo '${say}'`, `${input} | git credential fill | git credential approve && echo 'Saved.'`, '')
  writeFileSync(file, lines.join('\n'))
  return `sh '${file.replace(/'/g, `'\\''`)}'`
}

/** The terminal command for one setup step (install or sign in to gh / glab, or save a Bitbucket token in Git). */
function setupCommand(step, host) {
  if (!/^[\w.:-]+$/.test(String(host || ''))) throw new GitError('unexpected host name')
  const commands = {
    'glab-install': 'winget install --id GLab.GLab -e --accept-package-agreements --accept-source-agreements',
    'glab-login': `glab auth login --hostname ${host}`,
    'gh-install': 'winget install --id GitHub.cli -e --accept-package-agreements --accept-source-agreements',
    'gh-login': `gh auth login --hostname ${host} --web --git-protocol https`,
    'bb-login': () => bitbucketLoginCommand(host),
    'bb-relogin': () => bitbucketLoginCommand(host, { replace: true })
  }
  const command = commands[step]
  if (!command) throw new GitError('unknown setup step')
  return typeof command === 'function' ? command() : command
}
async function runSetup(orca, ws, step, host, title) {
  const command = setupCommand(step, host)
  toolMemo.clear() // signed in or installed afterwards: look again
  credCache.clear()
  authStyle.clear()
  // gh and glab run on this machine: sign in here, in a terminal of a workspace on this machine
  if (ws?.host) ws = (await listWorkspaces(orca)).find((w) => !w.host)
  if (!ws || !orca.host.has('terminal.create')) return { ran: false, command }
  await orca.host.call('terminal.create', { workspaceId: ws.id, title, command })
  return { ran: true, command }
}

/** Set up one-click merge requests in an Orca terminal, where any prompt (a browser sign-in, a token) is visible. */
async function mrSetup(orca, repo, { step }) {
  const info = await mrInfo(repo, 'HEAD').catch(() => null)
  const host = info?.host || (/^gh-/.test(step) ? 'github.com' : /^bb-/.test(step) ? 'bitbucket.org' : 'gitlab.com')
  const ws = (await listWorkspaces(orca)).find((w) => isWorkspaceOf(w, repo))
  return runSetup(orca, ws, step, host, 'Merge request setup')
}

// ---------- review inbox: pull/merge requests waiting for you, across every repository ----------

/** Every GitHub/GitLab host the person's Orca workspaces push to, plus github.com and the open repo's host. */
let hostsCache = null
async function forgeHosts(orca, where) {
  // kept a minute, but only once Orca listed some workspaces (right after starting it may list none)
  const list = hostsCache && Date.now() - hostsCache.at < 60_000 ? hostsCache.list : await (async () => {
    // github.com always (its inbox, once gh or a Git login is signed in); implied: no open repository is there
    const found = new Map([['github|github.com', { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: '', implied: true }]])
    const ws = orca ? await listWorkspaces(orca) : []
    await Promise.all(
      ws.slice(0, 60).map(async (w) => {
        const r = await inRepo(w.path, (dir) => defaultRemote(dir).then((rm) => rm && remoteWhere(dir, rm))).catch(() => null)
        if (r) found.set(`${r.kind}|${r.host}`, { ...r, path: '' })
      })
    )
    const value = [...found.values()]
    if (ws.length) hostsCache = { at: Date.now(), list: value }
    return value
  })()
  const out = new Map(list.map((h) => [`${h.kind}|${h.host}`, h]))
  if (where) out.set(`${where.kind}|${where.host}`, { ...where, path: '' })
  return [...out.values()]
}

const jsonOf = (r) => {
  try {
    return JSON.parse(r.stdout)
  } catch {
    return null
  }
}

/** One inbox item list from four queries: review requested, assigned, opened by me, open in this repository. */
function collect(lists, make) {
  const items = new Map()
  for (const [list, role] of lists) {
    for (const x of Array.isArray(list) ? list : []) {
      const it = make(x)
      const prev = items.get(it.url) || { ...it, roles: [] }
      prev.roles.push(role)
      items.set(it.url, prev)
    }
  }
  return [...items.values()]
}

const MERGED_PAGE = 20

const RATE_LIMIT = /rate limit|secondary rate|abuse detection/i
const isLimitError = (e) => !!(e instanceof HoldError || e?.isLimit || e?.status === 429 || (e?.status === 403 && e?.resetAt != null))
const isNoRetry = (e) => e instanceof HoldError || e instanceof BudgetError || isLimitError(e) || (e?.status >= 400 && e?.status < 500)

// GitHub allows 30 searches a minute; ghSearch enforces the budget's search-only hold.
async function ghSearch(host, fn) {
  const h = serviceHost(host)
  const hold = budget.activeHold(h, 'search')
  if (hold) {
    markRefused()
    throw new HoldError(h, hold.until, hold.scope)
  }
  try {
    return await fn()
  } catch (e) {
    if (e instanceof HoldError || RATE_LIMIT.test(e.message) || budget.holdUntil(h, 'search') > now()) {
      if (budget.holdUntil(h, 'search') <= now()) budget.noteLimit(h, { until: e.resetAt || null, scope: 'search' })
    }
    throw e
  }
}

/** opt.page: which page of merged ones; opt.mergedOnly: only that page (Show more). The list's .more says if more merged ones wait. */
const ghLogin = new Map() // exec|host|who → the signed-in login
async function githubInbox(h, where, via, { page = 1, mergedOnly = false, merged: merged_ = mergedOnly, others = [], ctx = null, force = false, track = null, composeOnly = false, fromPoll = false, afterActionSeq = 0, startClearGen = cacheClearGen } = {}) {
  const otherRepos = others.filter((o) => o.kind === 'github' && o.host === h.host && /^[\w.-]+\/[\w.-]+$/.test(o.path)).map((o) => o.path).slice(0, 12)
  const here = where?.kind === 'github' && where.host === h.host && /^[\w.-]+\/[\w.-]+$/.test(where.path) ? where.path : null
  const base = { provider: 'github', host: h.host, protocol: h.protocol, via }
  const readList = async (id, fetchFn) => {
    if (cacheClearGen !== startClearGen) throw clearedError()
    const r = mergedOnly ? { value: await fetchFn(), at: now(), failed: false, fromCache: false, refresh: null } : await listRead(ctx, id, fetchFn, { force, composeOnly, fromPoll, afterActionSeq, startClearGen })
    if (cacheClearGen !== startClearGen) throw clearedError()
    recordTrack(track, ctx, r)
    return r
  }
  const warnings = []
  if (via === 'cli') {
    const env = h.host === 'github.com' ? undefined : { GH_HOST: h.host }
    const meR = await readList('user', async () => {
      const r = await forgeCli(h.host, 'gh', ['api', 'user', '--jq', '.login'], { timeout: 20_000, env, ctx })
      if (r.code !== 0) {
        const msg = (r.stderr || r.stdout).trim() || 'gh api user failed'
        const status = CLI_HTTP_401.test(msg) ? 401 : /\bHTTP\s+403\b|\b403\s+Forbidden\b/i.test(msg) ? 403 : undefined
        throw Object.assign(new GitError(msg), status ? { status } : {})
      }
      return { login: r.stdout.trim() }
    }).catch((e) => {
      if (e instanceof HoldError || isLimitError(e) || e?.status === 401 || e?.cliAccountSwitched || e?.cacheCleared) throw e
      return { value: { login: '' } }
    })
    base.me = meR?.value?.login || ''
    const fields = 'number,title,url,repository,author,updatedAt,isDraft,labels,commentsCount,state,assignees'
    const ghRun = async (args) => {
      const r = await forgeCli(h.host, 'gh', args, { timeout: 30_000, env, ctx })
      if (r.code !== 0) {
        const msg = (r.stderr || r.stdout).trim() || 'gh could not search'
        const status = CLI_HTTP_401.test(msg) ? 401 : /\bHTTP\s+403\b|\b403\s+Forbidden\b/i.test(msg) ? 403 : undefined
        throw Object.assign(new GitError(msg), status ? { status } : {})
      }
      const parsed = jsonOf(r)
      if (!Array.isArray(parsed)) throw new GitError(`${h.host} answered without a list`)
      for (const p of parsed) {
        if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.number !== 'number' || typeof p.url !== 'string' || !p.url || typeof p.title !== 'string') {
          throw new GitError(`${h.host} answered with a malformed pull request`)
        }
        if (p.labels != null && (!Array.isArray(p.labels) || p.labels.some((l) => !l || typeof l !== 'object'))) {
          throw new GitError(`${h.host} answered with a malformed pull request`)
        }
      }
      return parsed
    }
    const search = (id, ...q) =>
      readList(id, () => ghSearch(h.host, () => ghRun(['search', 'prs', ...q, '--state=open', '--json', fields, '--limit', '50'])))
        .then((r) => {
          if (r.miss && r.error) {
            warnings.push(r.error.message)
            return { ok: true, items: [] }
          }
          return { ok: true, items: Array.isArray(r.value) ? r.value : [] }
        })
        .catch((e) => {
          if (e?.status === 401 || e?.cliAccountSwitched || e?.cacheCleared) throw e
          if (track && !isLimitError(e) && !(e instanceof BudgetError)) track.anyFailed = true
          if (e?.refresh && track) track.refreshes.push(e.refresh)
          if (e?.status === 403 && !isLimitError(e)) {
            warnings.push(e.message)
            return { ok: true, items: [] }
          }
          return { ok: false, err: e, items: [] }
        })
    // gh search has no page: ask for all up to this page, keep this page
    const merged = (id, ...q) =>
      readList(id, async () => {
        const all = await ghSearch(h.host, () => ghRun(['search', 'prs', ...q, '--merged', '--sort', 'updated', '--json', fields, '--limit', String(MERGED_PAGE * page)]))
        return all.slice(MERGED_PAGE * (page - 1))
      })
        .then((r) => ({ ok: true, items: r.value }))
        .catch((e) => {
          if (e?.status === 401 || e?.cliAccountSwitched || e?.cacheCleared) throw e
          return { ok: false, err: e, items: [] }
        })
    const none = Promise.resolve({ ok: true, items: [] })
    const open = (id, ...q) => (mergedOnly ? none : search(id, ...q))
    const done = (id, ...q) => (merged_ ? merged(id, ...q) : none)
    const otherArgs = otherRepos.flatMap((x) => ['--repo', x])
    const [rev, asg, mine, repo, dRev, dAsg, dMine, dRepo, oth] = await Promise.all([
      open('github:cli:open:review', '--review-requested=@me'),
      open('github:cli:open:assigned', '--assignee=@me'),
      open('github:cli:open:mine', '--author=@me'),
      here ? open(`github:cli:open:repo:${here}`, '--repo', here) : none,
      mergedOnly ? none : done('github:cli:merged:involves', '--involves=@me'), // All lists this repository's merged ones only
      none,
      none,
      here ? done(`github:cli:merged:repo:${here}`, '--repo', here) : none,
      otherArgs.length ? open(`github:cli:open:others:${otherRepos.join(',')}`, ...otherArgs) : none
    ])
    if (!mergedOnly && !rev.ok && !asg.ok) throw rev.err || asg.err || new GitError('gh could not list pull requests')
    if (mergedOnly && !dRepo.ok) throw dRepo.err || new GitError('gh could not list merged pull requests')
    const roles = ['review', 'assigned', 'mine', 'repo']
    const more = [dRev, dAsg, dMine, dRepo].some((r) => r.items.length >= MERGED_PAGE)
    return Object.assign(
      withMore(
        more,
        collect([...[rev, asg, mine, repo, dRev, dAsg, dMine, dRepo].map((r, i) => [r.items, roles[i % 4]]), [oth.items, 'repo']], (p) => ({
          ...base,
          state: p.state === 'MERGED' || p.state === 'merged' ? 'merged' : /closed/i.test(p.state || '') ? 'closed' : 'open',
          url: p.url,
          number: p.number,
          title: p.title,
          repo: p.repository?.nameWithOwner || p.repository?.name || '',
          author: p.author?.login || '',
          head: null,
          updated: Date.parse(p.updatedAt) / 1000,
          draft: !!p.isDraft,
          labels: (p.labels || []).map((l) => l.name).filter(Boolean),
          comments: p.commentsCount ?? null,
          noAssignee: Array.isArray(p.assignees) ? !p.assignees.length : undefined
        }))
      ),
      { warnings }
    )
  }
  // the saved Git login: @me works only for user tokens, so ask who that is first
  const ghWho = ctx ? ctx.who : await whoFor(h, 'git')
  const ghKey = ghWho ? `${ctx?.exec || execKey()}|${serviceHost(h.host)}|${ghWho}` : null
  const fetchUser = async () => {
    const r = await forgeApi(h, 'GET', '/user', { ctx, startClearGen })
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.login !== 'string' || !r.login) {
      throw new GitError(`could not tell who is signed in to ${h.host}`)
    }
    return { login: r.login }
  }
  let me
  if ((mergedOnly || cacheOff()) && ghKey && ghLogin.has(ghKey)) {
    me = { login: ghLogin.get(ghKey) }
  } else {
    const userRes = await readList('user', fetchUser)
    if (composeOnly && userRes.miss) return Object.assign(withMore(false, []), { warnings })
    me = userRes.value
    if (!me?.login) throw new GitError(`could not tell who is signed in to ${h.host}`)
    if (ghKey) ghLogin.set(ghKey, me.login)
  }
  base.me = me.login
  const url = (s, st, n) => `/search/issues?per_page=${n}&sort=updated${st === 'merged' ? `&page=${page}` : ''}&q=${encodeURIComponent(`is:pr is:${st} ${s}`)}`
  const fetchSearch = async (s, st = 'open', n = 50) => {
    const r = await ghSearch(h.host, () => forgeApi(h, 'GET', url(s, st, n), { ctx, startClearGen }))
    if (!r || typeof r !== 'object' || !Array.isArray(r.items)) throw new GitError(`${h.host} answered without a list`)
    if (r.incomplete_results === true) throw new GitError(`${h.host} search returned incomplete results`)
    for (const p of r.items) {
      if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.number !== 'number' || typeof p.html_url !== 'string' || !p.html_url || typeof p.title !== 'string') {
        throw new GitError(`${h.host} answered with a malformed pull request`)
      }
      if (p.labels != null && (!Array.isArray(p.labels) || p.labels.some((l) => !l || typeof l !== 'object'))) {
        throw new GitError(`${h.host} answered with a malformed pull request`)
      }
    }
    return r.items
  }
  let authErr = null
  let clearErr = null
  let limitErr = null
  let firstErr = null
  const q = (id, s, st = 'open', n = 50, label = id) =>
    readList(id, () => fetchSearch(s, st, n))
      .then((r) => {
        if (r.miss && r.error) {
          warnings.push(`${label}: ${r.error.message}`)
          return []
        }
        return Array.isArray(r.value) ? r.value : []
      })
      .catch((e) => {
        if (e?.cacheCleared) {
          clearErr ||= e
          return null
        }
        if (e?.status === 401) {
          authErr ||= e
          return null
        }
        if (isLimitError(e) || e instanceof BudgetError) {
          limitErr ||= e
          return null
        }
        if (e?.refresh && track) track.refreshes.push(e.refresh)
        if (e?.status === 403 && !isLimitError(e)) {
          warnings.push(`${label}: ${e.message}`)
          return []
        }
        if (track) track.anyFailed = true
        firstErr ||= e
        warnings.push(`${label}: ${e.message}`)
        return null
      })
  const scopes = [
    ['github:search:open:review', `review-requested:${me.login}`, 'review'],
    ['github:search:open:assigned', `assignee:${me.login}`, 'assigned'],
    ['github:search:open:mine', `author:${me.login}`, 'mine'],
    here ? [`github:search:open:repo:${here}`, `repo:${here}`, here] : null
  ]
  const roles = ['review', 'assigned', 'mine', 'repo']
  // open ones; merged ones only for the All tab: everything I am part of, and this repo (two searches)
  const doneScopes = [
    mergedOnly ? null : ['github:search:merged:involves', `involves:${me.login}`, 'merged'],
    null,
    null,
    here ? [`github:search:merged:repo:${here}`, `repo:${here}`, here] : null
  ] // All: this repo's only
  const lists = await Promise.all([
    ...scopes.map((entry) => (entry && !mergedOnly ? q(entry[0], entry[1], 'open', 50, entry[2]) : [])),
    ...doneScopes.map((entry) => (entry && merged_ ? q(entry[0], entry[1], 'merged', MERGED_PAGE, entry[2]) : []))
  ])
  if (clearErr || cacheClearGen !== startClearGen) throw clearErr || clearedError()
  if (authErr) throw authErr
  if (!composeOnly && !mergedOnly && lists.slice(0, 3).every((l) => l === null)) {
    throw limitErr || firstErr || new GitError(`could not search pull requests on ${h.host}`)
  }
  if (!composeOnly && mergedOnly && here && lists[7] === null) {
    throw limitErr || firstErr || new GitError(`could not search merged pull requests on ${h.host}`)
  }
  const bgRefused = mergedOnly && budget.isBackground() && (limitErr instanceof HoldError || limitErr instanceof BudgetError)
  if (limitErr && !bgRefused) warnings.push(limitErr.message)
  // the other repositories open in Orca: all their open pull requests, in one search
  const othersList = otherRepos.length
    ? (await q(
        `github:search:${mergedOnly ? 'merged' : 'open'}:others:${otherRepos.join(',')}`,
        otherRepos.map((x) => `repo:${x}`).join(' '),
        mergedOnly ? 'merged' : 'open',
        mergedOnly ? MERGED_PAGE : 100,
        'other repositories'
      )) || []
    : []
  if (clearErr || cacheClearGen !== startClearGen) throw clearErr || clearedError()
  if (authErr) throw authErr
  const finalBgRefused = mergedOnly && budget.isBackground() && (limitErr instanceof HoldError || limitErr instanceof BudgetError)
  const safeLists = lists.map((l) => l || [])
  const more = safeLists.slice(4).some((l) => l.length >= MERGED_PAGE)
  return Object.assign(
    withMore(
      more,
      collect([...safeLists.map((l, i) => [l, roles[i % 4]]), [othersList, 'repo']], (p) => ({
        ...base,
        state: p.pull_request?.merged_at ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
        mergedAt: p.pull_request?.merged_at ? Date.parse(p.pull_request.merged_at) / 1000 : null,
        url: p.html_url,
        number: p.number,
        title: p.title,
        repo: String(p.repository_url || '').replace(/^.*\/repos\//, ''),
        author: p.user?.login || '',
        head: null,
        updated: Date.parse(p.updated_at) / 1000,
        draft: !!p.draft,
        labels: (p.labels || []).map((l) => l.name).filter(Boolean),
        comments: p.comments ?? null,
        noAssignee: Array.isArray(p.assignees) ? !p.assignees.length : undefined
      }))
    ),
    { warnings, ...(finalBgRefused ? { refused: true } : {}) }
  )
}

const withMore = (more, list) => Object.assign(list, { more })

/** GET from the GitLab API through glab (cli) or the saved Git login (git). */
function gitlabGet(h, via, apiPath, opts = {}) {
  if (opts.startClearGen !== undefined && cacheClearGen !== opts.startClearGen) return Promise.reject(clearedError())
  if (via === 'cli') {
    return forgeCli(h.host, 'glab', ['api', '--hostname', h.host, apiPath], { timeout: 30_000, ctx: opts.ctx, startClearGen: opts.startClearGen }).then((r) => {
      if (r.code !== 0) {
        const msg = (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n') || 'glab api failed'
        const status = CLI_HTTP_401.test(msg) ? 401 : /\bHTTP\s+403\b|\b403\s+Forbidden\b/i.test(msg) ? 403 : undefined
        throw Object.assign(new GitError(msg), status ? { status } : {})
      }
      return jsonOf(r)
    })
  }
  return forgeApi(h, 'GET', '/' + apiPath, opts)
}

/** The item the merge request tab shows for one GitLab merge request. */
const gitlabItem = (h, via, me) => (m) => ({
  state: m.state === 'merged' ? 'merged' : m.state === 'closed' ? 'closed' : 'open',
  mergedAt: m.merged_at ? Date.parse(m.merged_at) / 1000 : null,
  provider: 'gitlab',
  host: h.host,
  protocol: h.protocol,
  via,
  me,
  url: m.web_url,
  number: m.iid,
  projectId: m.project_id,
  title: m.title,
  repo: m.references?.full?.replace(/!\d+$/, '') || '',
  author: m.author?.username || '',
  source: m.source_branch,
  target: m.target_branch,
  head: m.sha || m.diff_refs?.head_sha || m.head_pipeline?.sha || null,
  updated: Date.parse(m.updated_at) / 1000,
  created: Date.parse(m.created_at) / 1000 || 0,
  draft: !!(m.draft || m.work_in_progress),
  labels: (m.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean),
  comments: m.user_notes_count ?? null,
  conflicts: !!m.has_conflicts,
  noReviewer: Array.isArray(m.reviewers) && !m.reviewers.length,
  noAssignee: Array.isArray(m.assignees) ? !m.assignees.length : !m.assignee
})

async function gitlabInbox(h, where, via, { page = 1, mergedOnly = false, merged: merged_ = mergedOnly, others = [], ctx = null, force = false, track = null, composeOnly = false, fromPoll = false, afterActionSeq = 0, startClearGen = cacheClearGen } = {}) {
  const readList = async (id, fetchFn) => {
    if (cacheClearGen !== startClearGen) throw clearedError()
    const r = mergedOnly ? { value: await fetchFn(), at: now(), failed: false, fromCache: false, refresh: null } : await listRead(ctx, id, fetchFn, { force, composeOnly, fromPoll, afterActionSeq, startClearGen })
    if (cacheClearGen !== startClearGen) throw clearedError()
    recordTrack(track, ctx, r)
    return r
  }
  const meRes = await readList('user', async () => {
    const r = await gitlabGet(h, via, 'user', { ctx, startClearGen })
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.username !== 'string' || !r.username) {
      throw new GitError(`${via === 'cli' ? 'glab is' : 'the saved Git login is'} not signed in to ${h.host}`)
    }
    return { username: r.username }
  })
  if (composeOnly && meRes.miss) return Object.assign(withMore(false, []), { mergedTotal: null, warnings: [] })
  const me = meRes.value
  if (!me?.username) throw new GitError(`${via === 'cli' ? 'glab is' : 'the saved Git login is'} not signed in to ${h.host}`)
  const q = 'merge_requests?state=opened&scope=all&per_page=50'
  const u = encodeURIComponent(me.username)
  const herePath = where?.kind === 'gitlab' && where.host === h.host ? where.path : null
  const here = herePath ? `projects/${projectPath(herePath)}/merge_requests?state=opened&per_page=50` : null
  // each list is tried twice for user requests (not in background refreshes, never on limits/auth errors)
  const mapGitlab = gitlabItem(h, via, me.username)
  const once = async (p) => {
    if (cacheClearGen !== startClearGen) throw clearedError()
    const r = await gitlabGet(h, via, p, { ctx, startClearGen })
    if (!Array.isArray(r)) throw new GitError(`${h.host} answered without a list`)
    for (const m of r) {
      if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.iid !== 'number' || typeof m.web_url !== 'string' || !m.web_url || typeof m.title !== 'string') {
        throw new GitError(`${h.host} answered with a malformed merge request`)
      }
      if (m.labels != null && (!Array.isArray(m.labels) || m.labels.some((l) => l == null || (typeof l !== 'string' && typeof l !== 'object')))) {
        throw new GitError(`${h.host} answered with a malformed merge request`)
      }
      mapGitlab(m)
    }
    return r
  }
  const fetchList = async (p) => {
    try {
      return await once(p)
    } catch (e) {
      if (e?.cacheCleared || cacheClearGen !== startClearGen) throw e?.cacheCleared ? e : clearedError()
      if (budget.isBackground() || isNoRetry(e)) throw e
      await sleep(800)
      if (cacheClearGen !== startClearGen) throw clearedError()
      return once(p)
    }
  }
  const warnings = []
  let limitErr = null
  let authErr = null
  let cliSwitchErr = null
  let clearErr = null
  const soft = (id, p, label) =>
    readList(id, () => fetchList(p))
      .then((r) => {
        if (r.error && (isLimitError(r.error) || r.error instanceof BudgetError)) limitErr ||= r.error
        if (r.miss && r.error) {
          warnings.push(`${label || id}: ${r.error.message}`)
          return null
        }
        return r.value
      })
      .catch((e) => {
        if (e?.cacheCleared) {
          clearErr ||= e
          return null
        }
        if (e?.status === 401) {
          authErr ||= e
          return null
        }
        if (e?.cliAccountSwitched) {
          cliSwitchErr ||= e
          return null
        }
        if (isLimitError(e) || e instanceof BudgetError) {
          limitErr ||= e
          return null
        }
        if (e?.refresh && track) track.refreshes.push(e.refresh)
        if (e?.status === 403 && !isLimitError(e)) {
          warnings.push(`${label || id}: ${e.message}`)
          return []
        }
        if (track) track.anyFailed = true
        warnings.push(`${label || id}: ${e.message}`)
        return null
      })
  // merged ones too (for the All tab): the latest of each list
  const done = (p) => p.replace('state=opened', 'state=merged').replace('per_page=50', `per_page=${MERGED_PAGE}&page=${page}&order_by=updated_at`)
  const open = (id, p, label) => (mergedOnly ? [] : soft(id, p, label))
  const old = (id, p, label) => (merged_ && !mergedOnly ? soft(id, done(p), label) : []) // the All tab lists this repo's merged ones only
  const [rev, asg, mine, repo, dRev, dAsg, dMine, dRepo] = await Promise.all([
    open('gitlab:open:reviewer', `${q}&reviewer_username=${u}`, 'reviewer'),
    open('gitlab:open:assignee', `${q}&assignee_username=${u}`, 'assignee'),
    open('gitlab:open:author', `${q}&author_username=${u}`, 'author'),
    here ? open(`gitlab:open:project:${herePath}`, here, herePath) : [],
    old('gitlab:merged:reviewer', `${q}&reviewer_username=${u}`, 'reviewer'),
    old('gitlab:merged:assignee', `${q}&assignee_username=${u}`, 'assignee'),
    old('gitlab:merged:author', `${q}&author_username=${u}`, 'author'),
    here && merged_ ? soft(`gitlab:merged:project:${herePath}`, done(here), herePath) : []
  ])
  if (clearErr || cacheClearGen !== startClearGen) throw clearErr || clearedError()
  if (authErr) throw authErr
  if (cliSwitchErr) throw cliSwitchErr
  if (!composeOnly && (mergedOnly ? dRepo === null : rev === null && asg === null && mine === null)) {
    if (limitErr) throw limitErr
    throw new GitError(`could not list merge requests on ${h.host} (it did not answer); showing the last list`)
  }
  const more = [dRev, dAsg, dMine, dRepo].some((l) => l?.length >= MERGED_PAGE)
  // the ones of mine merged in the last 12 hours: a pipeline may still run after the merge, and they
  // stay in Review until it is done; plus how many this repository has merged in all (the All count)
  let recent = [[], [], []]
  let mergedTotal = null
  // the other repositories open in Orca: every open merge request, whoever opened it
  const otherProjects = others.filter((o) => o.kind === 'gitlab' && o.host === h.host && (!where || o.path !== where.path)).slice(0, 30)
  const othersLists = await pool(otherProjects, 4, async (o) => {
    const url = mergedOnly ? `projects/${projectPath(o.path)}/merge_requests?state=merged&per_page=${MERGED_PAGE}&page=${page}&order_by=updated_at` : `projects/${projectPath(o.path)}/merge_requests?state=opened&per_page=50`
    const got = await soft(`gitlab:open:project:${o.path}`, url, o.path)
    return got || []
  })
  if (clearErr || cacheClearGen !== startClearGen) throw clearErr || clearedError()
  if (authErr) throw authErr
  if (cliSwitchErr) throw cliSwitchErr
  const othersMore = mergedOnly && othersLists.some((l) => l.length >= MERGED_PAGE)
  if (!mergedOnly) {
    const r12 = (id, p) =>
      soft(
        id,
        `${p.replace('state=opened', 'state=merged').replace('per_page=50', 'per_page=20')}&updated_after=${encodeURIComponent(new Date(now() - 12 * 3600_000).toISOString())}`,
        id
      ).then((x) => x || [])
    recent = await Promise.all([
      r12('gitlab:recent:reviewer', `${q}&reviewer_username=${u}`),
      r12('gitlab:recent:assignee', `${q}&assignee_username=${u}`),
      r12('gitlab:recent:author', `${q}&author_username=${u}`)
    ])
    if (clearErr || cacheClearGen !== startClearGen) throw clearErr || clearedError()
    if (here && via === 'git') {
      const totalRes = await readList(`gitlab:mergedTotal:${herePath}`, async () => {
        const x = await forgeApi(h, 'GET', '/' + here.replace('state=opened', 'state=merged').replace('per_page=50', 'per_page=1'), { total: true, ctx, startClearGen })
        if (!Array.isArray(x?.json)) throw new GitError(`${h.host} answered without a list`)
        return x.total
      }).catch((e) => {
        if (e?.cacheCleared) clearErr ||= e
        return null
      })
      mergedTotal = totalRes?.value ?? null
    }
  }
  if (clearErr || cacheClearGen !== startClearGen) throw clearErr || clearedError()
  if (authErr) throw authErr
  if (cliSwitchErr) throw cliSwitchErr
  const list = collect([[rev, 'review'], [asg, 'assigned'], [mine, 'mine'], [repo, 'repo'], [dRev, 'review'], [dAsg, 'assigned'], [dMine, 'mine'], [dRepo, 'repo'], [recent[0], 'review'], [recent[1], 'assigned'], [recent[2], 'mine'], ...othersLists.map((l) => [l, 'repo'])], gitlabItem(h, via, me.username))
  for (const it of list) if (it.state === 'merged' && it.mergedAt && now() / 1000 - it.mergedAt < 12 * 3600) it.recent = true
  const bgRefused = mergedOnly && budget.isBackground() && (limitErr instanceof HoldError || limitErr instanceof BudgetError)
  return Object.assign(withMore(more || othersMore, list), { mergedTotal, warnings, ...(bgRefused ? { refused: true } : {}) })
}

// ---------- Bitbucket Cloud (pull requests through api.bitbucket.org with the saved Git login) ----------

const BB_REPO = /^[\w.-]+\/[\w.-]+$/ // workspace/repo
const bbPr = (path, id) => `/repositories/${path}/pullrequests/${id}`
// reviewers and participants (who approved, who asked for changes) are not in a list by default
const BB_FIELDS = `fields=${encodeURIComponent('+values.reviewers,+values.participants,+values.draft')}`
const bbState = (s) => (s === 'MERGED' ? 'merged' : s === 'OPEN' ? 'open' : 'closed') // DECLINED, SUPERSEDED
const bbWho = (u) => u?.nickname || u?.display_name || u?.username || ''
const bbMe = new Map() // exec|host|who → the signed-in account
async function bitbucketUser(h, cwd, ctx) {
  const effCtx = ctx || (await ctxFor(h, null, 'git', cwd))
  const key = effCtx ? `${effCtx.exec}|${effCtx.host}|${effCtx.who}` : null
  if (key && bbMe.has(key)) return bbMe.get(key)
  const me = await forgeApi(h, 'GET', '/user', { cwd, ctx: effCtx })
  if (!me?.uuid) throw new GitError(`could not tell who is signed in to ${h.host}`)
  if (key) bbMe.set(key, me)
  return me
}
/** A Bitbucket "next" link as a path for forgeApi (it is a full URL on api.bitbucket.org/2.0). */
const bbNext = (u) => {
  try {
    const x = new URL(u)
    return x.pathname.replace(/^\/2\.0(?=\/)/, '') + x.search
  } catch {
    return null
  }
}
/** Every value of a Bitbucket list, following "next" up to `pages` pages; rejects when any page fails or is not a list. */
async function bbValues(h, url, pages = 5, opts = {}) {
  let r = await forgeApi(h, 'GET', url, opts)
  if (!Array.isArray(r?.values)) throw new GitError(`${h.host} answered without a list`)
  const out = [...r.values]
  for (let i = 1; i < pages && r.next; i++) {
    const next = bbNext(r.next)
    if (!next) throw new GitError(`${h.host} answered with an invalid next page link`)
    r = await forgeApi(h, 'GET', next, opts)
    if (!Array.isArray(r?.values)) throw new GitError(`${h.host} answered without a list`)
    out.push(...r.values)
  }
  return out
}

/** The approvals and change requests of a pull request, from its reviewers and participants. */
function bbVotes(pr, me) {
  const state = new Map()
  for (const r of pr.reviewers || []) if (r?.uuid) state.set(r.uuid, { name: bbWho(r), state: 'pending' })
  for (const p of Array.isArray(pr.participants) ? pr.participants : []) {
    const st = p.approved || p.state === 'approved' ? 'approved' : p.state === 'changes_requested' ? 'changes' : p.role === 'REVIEWER' ? 'pending' : null
    if (st && p.user?.uuid) state.set(p.user.uuid, { name: bbWho(p.user), state: st })
  }
  const approved = [...state.values()].filter((x) => x.state === 'approved').length
  return { people: state, approved, myApproved: !!me && state.get(me.uuid)?.state === 'approved' }
}

/** The item the pull request tab shows for one Bitbucket pull request. */
const bitbucketItem = (h, via, me) => (p) => {
  const v = bbVotes(p, me)
  return {
    state: bbState(p.state),
    mergedAt: p.state === 'MERGED' ? Date.parse(p.updated_on) / 1000 : null,
    provider: 'bitbucket',
    host: h.host,
    protocol: h.protocol,
    via,
    me: me ? bbWho(me) : '',
    url: p.links?.html?.href || '',
    number: p.id,
    title: p.title || '',
    repo: p.destination?.repository?.full_name || '',
    author: bbWho(p.author),
    source: p.source?.branch?.name,
    target: p.destination?.branch?.name,
    head: p.source?.commit?.hash || null,
    updated: Date.parse(p.updated_on) / 1000,
    created: Date.parse(p.created_on) / 1000 || 0,
    draft: !!p.draft,
    labels: [],
    comments: p.comment_count ?? null,
    noReviewer: Array.isArray(p.reviewers) ? !p.reviewers.length : undefined,
    myApproved: v.myApproved,
    approvedCount: v.approved,
    approvalsRequired: null
  }
}

/**
 * Bitbucket has no search across repositories: the open pull requests of this repository and of the
 * other Bitbucket repositories open in Orca (review / mine from their reviewers and author), plus
 * every open one I opened anywhere. The All tab adds this repository's merged ones.
 */
async function bitbucketInbox(h, where, via, { page = 1, mergedOnly = false, merged: merged_ = mergedOnly, others = [], ctx = null, force = false, track = null, composeOnly = false, fromPoll = false, afterActionSeq = 0, startClearGen = cacheClearGen } = {}) {
  const readList = async (id, fetchFn) => {
    if (cacheClearGen !== startClearGen) throw clearedError()
    const r = mergedOnly ? { value: await fetchFn(), at: now(), failed: false, fromCache: false, refresh: null } : await listRead(ctx, id, fetchFn, { force, composeOnly, fromPoll, afterActionSeq, startClearGen })
    if (cacheClearGen !== startClearGen) throw clearedError()
    recordTrack(track, ctx, r)
    return r
  }
  // a token without the account scope cannot say who it is: a 403 on /user is a valid cached answer
  const bbWhoKey = ctx ? `${ctx.exec}|${ctx.host}|${ctx.who}` : await whoFor(h, 'git').then((w) => (w ? `${execKey()}|${serviceHost(h.host)}|${w}` : null))
  let meErr = null
  let meRes
  if ((mergedOnly || cacheOff()) && bbWhoKey && bbMe.has(bbWhoKey)) {
    meRes = { value: bbMe.get(bbWhoKey) }
  } else {
    meRes = await readList('user', async () => {
      try {
        const u = await forgeApi(h, 'GET', '/user', { ctx, startClearGen })
        if (!u || typeof u !== 'object' || Array.isArray(u) || typeof u.uuid !== 'string' || !u.uuid) {
          throw new GitError(`could not tell who is signed in to ${h.host}`)
        }
        if (bbWhoKey) bbMe.set(bbWhoKey, u)
        return u
      } catch (e) {
        if (e?.status === 403 && !isLimitError(e)) return { denied: true }
        throw e
      }
    }).catch((e) => {
      if (e?.status === 401 || e?.cacheCleared) throw e
      meErr = e
      return null
    })
  }
  if (composeOnly && meRes?.miss) return Object.assign(withMore(false, []), { warnings: [] })
  const me = meRes?.value && !meRes.value.denied ? meRes.value : null
  const here = where?.kind === 'bitbucket' && where.host === h.host && BB_REPO.test(where.path) ? where.path : null
  const repos = [...new Set([here, ...others.filter((o) => o.kind === 'bitbucket' && o.host === h.host && BB_REPO.test(o.path)).map((o) => o.path)].filter(Boolean))].slice(0, 30)
  const mapBb = bitbucketItem(h, via, me)
  const list = async (url) => {
    if (cacheClearGen !== startClearGen) throw clearedError()
    const rows = await bbValues(h, url, /[?&]state=OPEN/.test(url) ? 4 : 1, { ctx, startClearGen })
    for (const p of rows) {
      if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.id !== 'number' || typeof p.links?.html?.href !== 'string' || !p.links.html.href) {
        throw new GitError(`${h.host} answered with a malformed pull request`)
      }
      if (p.reviewers != null && !Array.isArray(p.reviewers)) {
        throw new GitError(`${h.host} answered with a malformed pull request`)
      }
      mapBb(p)
    }
    return rows
  }
  const fetchWithRetry = async (url) => {
    try {
      return await list(url)
    } catch (e) {
      if (e?.cacheCleared || cacheClearGen !== startClearGen) throw e?.cacheCleared ? e : clearedError()
      if (budget.isBackground() || isNoRetry(e) || (e.status && e.status < 500)) throw e
      await sleep(+process.env.GITX_BB_RETRY || 800)
      if (cacheClearGen !== startClearGen) throw clearedError()
      return list(url)
    }
  }
  const failed = []
  const cachedWarnings = []
  let authErr = null
  let clearErr = null
  const soft = (id, url, what, { allow403 = false } = {}) =>
    readList(id, async () => {
      try {
        return await fetchWithRetry(url)
      } catch (e) {
        if (allow403 && e?.status === 403 && !isLimitError(e)) return { denied: true }
        throw e
      }
    })
      .then((r) => {
        if (r.error && (isLimitError(r.error) || r.error instanceof BudgetError)) {
          cachedWarnings.push(`${what}: ${String(r.error.message).replace(`${h.host}: `, '')}`)
        }
        if (r.miss && r.error) {
          cachedWarnings.push(`${what}: ${String(r.error.message).replace(`${h.host}: `, '')}`)
          return null
        }
        if (r.value && r.value.denied) return null
        return r.value
      })
      .catch((e) => {
        if (e?.cacheCleared) {
          clearErr ||= e
          return null
        }
        if (e?.status === 401) {
          authErr ||= e
          return null
        }
        if (e?.refresh && track) track.refreshes.push(e.refresh)
        if (track && !isLimitError(e) && !(e instanceof BudgetError)) track.anyFailed = true
        failed.push({ what, e })
        return null
      })
  const openUrl = (r) => `/repositories/${r}/pullrequests?state=OPEN&pagelen=50&${BB_FIELDS}`
  const mergedUrl = (r) => `/repositories/${r}/pullrequests?state=MERGED&sort=-updated_on&pagelen=${MERGED_PAGE}&page=${page}&${BB_FIELDS}`
  let answered = false
  const [repoLists, mine, dHere] = await Promise.all([
    pool(repos, 4, async (r) => {
      const url = mergedOnly ? mergedUrl(r) : openUrl(r)
      const got = await soft(`bitbucket:open:${r}`, url, r)
      if (got) answered = true
      return got
    }),
    // every open one I opened anywhere; when Bitbucket refuses it (403), the repositories' lists still say which are mine
    mergedOnly ? [] : me ? soft('bitbucket:mine', `/pullrequests/${encodeURIComponent(me.uuid)}?state=OPEN&pagelen=50&${BB_FIELDS}`, 'mine', { allow403: true }) : null,
    here && merged_ && !mergedOnly ? soft(`bitbucket:merged:${here}`, mergedUrl(here), here) : []
  ])
  if (clearErr || cacheClearGen !== startClearGen) throw clearErr || clearedError()
  if (authErr) throw authErr
  const repoFails = failed.filter((f) => f.what !== 'mine')
  // the login can see who it is but not pull requests (an OAuth token from Git Credential Manager
  // without the pull request scope, say): not signed in for this, so the page offers to replace it
  const denied = failed.find((f) => f.e.status === 401 || f.e.status === 403)
  if (denied && !answered && (mergedOnly || mine === null))
    throw Object.assign(new GitError(`The saved Git login for ${h.host} cannot read pull requests (HTTP ${denied.e.status}). Replace it with a Bitbucket API token that may read repositories and pull requests.`), { data: { kind: 'git-login-denied', status: denied.e.status } })
  const isBgGate = (e) => mergedOnly && budget.isBackground() && (e instanceof BudgetError || e instanceof HoldError)
  if (!composeOnly && (repos.length ? repoLists.every((l) => l === null) && (mergedOnly || mine === null) : !mergedOnly && mine === null)) {
    const f = repoFails[0] || failed[0] || (meErr && { e: meErr })
    if (isBgGate(f?.e)) return Object.assign(withMore(false, []), { warnings: [], refused: true })
    if (f?.e.data?.kind === 'git-login-denied' && !repos.length) throw f.e
    throw new GitError(`could not list pull requests on ${h.host}: ${f ? String(f.e.message).replace(new RegExp(`^${h.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: `), '') : 'no answer'}`)
  }
  const bgRefused = repoFails.some((f) => isBgGate(f.e)) || isBgGate(meErr)
  const warnings = [
    ...repoFails.filter((f) => !isBgGate(f.e)).map((f) => `${f.what}: ${String(f.e.message).replace(`${h.host}: `, '')}`),
    ...cachedWarnings
  ]
  const fromRepos = [...repoLists.filter(Boolean).flat(), ...(dHere || [])]
  const all = [...fromRepos, ...(mine || [])]
  const more = (mergedOnly ? repoLists : [dHere || []]).some((l) => l?.length >= MERGED_PAGE)
  const lists = [
    [fromRepos, 'repo'],
    [me ? all.filter((p) => p.author?.uuid === me.uuid) : [], 'mine'],
    [me ? all.filter((p) => (p.reviewers || []).some((r) => r?.uuid === me.uuid)) : [], 'review']
  ]
  return Object.assign(withMore(more, collect(lists, bitbucketItem(h, via, me))), { warnings, ...(bgRefused ? { refused: true } : {}) })
}

/** One Bitbucket pull request in full, in the shape of reviewDetail. */
async function bitbucketDetail(w, it) {
  const t = (s) => (s ? Date.parse(s) / 1000 : 0)
  let meErr = null
  const base = bbPr(w.path, w.number)
  const values = (p, pages = 1) => bbValues(w, p, pages).catch(() => [])
  const [pr, comments, commits, stat, statuses, me] = await Promise.all([
    forgeApi(w, 'GET', base),
    values(`${base}/comments?pagelen=100`, 10),
    values(`${base}/commits?pagelen=100`, 5),
    values(`${base}/diffstat?pagelen=500`),
    values(`${base}/statuses?pagelen=100`),
    bitbucketUser(w).catch((e) => ((meErr = e), null))
  ])
  if (!pr) throw new GitError('could not read the pull request')
  const v = bbVotes(pr, me)
  const sum = (k) => stat.reduce((n, f) => n + (f[k] || 0), 0)
  const ci = rollup(statuses.map((x) => x.state))
  const open = pr.state === 'OPEN'
  return {
    provider: 'bitbucket',
    title: pr.title || '',
    body: pr.description ?? pr.summary?.raw ?? '',
    state: bbState(pr.state),
    draft: !!pr.draft,
    author: bbWho(pr.author),
    created: t(pr.created_on),
    source: pr.source?.branch?.name || '',
    target: pr.destination?.branch?.name || '',
    headSha: pr.source?.commit?.hash || '',
    url: pr.links?.html?.href || it.url,
    labels: [],
    assignees: [],
    reviewers: [...v.people.values()],
    approvals: { given: v.approved, required: null },
    stats: { files: stat.length || null, add: stat.length ? sum('lines_added') : null, del: stat.length ? sum('lines_removed') : null },
    mergeable: open && ci === 'running' ? 'ci_still_running' : null,
    me: me ? bbWho(me) : it.me || '',
    myApproved: v.myApproved,
    // Approve shows unless it is my own (Bitbucket does not let the author approve). When /user does not
    // answer (a token without the account scope), it still shows: Bitbucket says no itself if it is mine
    canApprove: !me || pr.author?.uuid !== me.uuid,
    approveBlock: me && pr.author?.uuid === me.uuid ? 'own' : null,
    approveError: !me && meErr ? meErr.message : null,
    canUnapprove: true,
    // Bitbucket tells what else blocks a merge (its merge checks) only when asked to merge; while its
    // pipeline runs the merge queue waits for it (Bitbucket has no merge-when-it-passes in its API)
    merge: { ready: open && !pr.draft && ci !== 'running', canAuto: false, autoSet: false, reason: !open ? 'It is not open' : pr.draft ? 'Mark it as ready first: it is a draft' : ci === 'running' ? 'The pipeline is still running' : null, ci, squash: false, removeSource: !!pr.close_source_branch },
    comments: comments
      .filter((c) => !c.deleted && String(c.content?.raw || '').trim())
      .map((c) => ({ author: bbWho(c.user), body: c.content.raw, at: t(c.created_on), file: c.inline?.path || null, line: c.inline?.to ?? c.inline?.from ?? null }))
      .sort((a, b) => a.at - b.at),
    commits: commits.map((c) => ({ sha: c.hash, subject: String(c.message || '').split('\n')[0], author: bbWho(c.author?.user) || String(c.author?.raw || '').replace(/\s*<[^>]*>$/, ''), at: t(c.date) }))
  }
}

/** Approve, take back, request changes or comment on a Bitbucket pull request. */
async function bitbucketAct(w, action, text) {
  const base = bbPr(w.path, w.number)
  if (text) await forgeApi(w, 'POST', `${base}/comments`, { body: { content: { raw: text } } })
  if (action === 'approve') await forgeApi(w, 'POST', `${base}/approve`)
  else if (action === 'unapprove') await forgeApi(w, 'DELETE', `${base}/approve`)
  else if (action === 'changes') {
    // an earlier approval goes first ("not approved yet" is fine)
    await forgeApi(w, 'DELETE', `${base}/approve`).catch(() => null)
    await forgeApi(w, 'POST', `${base}/request-changes`)
  }
  return { ok: true }
}

/** Merge a Bitbucket pull request: a merge commit or squash, closing the source branch when asked. */
async function bitbucketMerge(w, it, wait = (fn) => fn()) {
  const o = it.options || {}
  const base = bbPr(w.path, w.number)
  const softWait = (fn, opts) =>
    wait(fn, opts).catch((e) => {
      if (e?.queueDeadline || stopped) throw e
      return null
    })
  const before = await softWait(() => forgeApi(w, 'GET', base))
  if (before?.state === 'MERGED') return { ok: true, state: 'merged' }
  if (before && before.state !== 'OPEN') throw new GitError(`It is ${bbState(before.state)}`)
  // the strategies the target branch allows (a repository can allow only squash or fast-forward, say)
  const target = before?.destination?.branch?.name
  const br = target ? await softWait(() => forgeApi(w, 'GET', `/repositories/${w.path}/refs/branches/${encodeURIComponent(target)}`)) : null
  const allowed = Array.isArray(br?.merge_strategies) && br.merge_strategies.length ? br.merge_strategies : null
  const want = o.squash ? ['squash', 'squash_fast_forward'] : ['merge_commit']
  const strategy = allowed ? want.find((s) => allowed.includes(s)) : want[0]
  if (o.squash && !strategy) throw new GitError(`${target} does not allow a squash merge on Bitbucket (it allows ${allowed.join(', ')})`)
  // "type" is required by Bitbucket's schema; with no strategy the branch's own default is used
  const body = { type: 'pullrequest_merge_parameters', ...(strategy ? { merge_strategy: strategy } : {}), ...(o.removeSource !== undefined ? { close_source_branch: !!o.removeSource } : {}) }
  let r = await wait(() => forgeApi(w, 'POST', `${base}/merge`, { body }))
  // a long merge (over about 30 s) goes on in the background (HTTP 202) with a task to follow: it
  // answers until the merge is done, or with why it failed (a conflict, a branch that moved)
  const task = r?.state !== 'MERGED' && /\/merge\/task-status\//.test(r?.links?.self?.href || '') ? bbNext(r.links.self.href) : null
  const poll = +process.env.GITX_QUEUE_POLL || 2000
  for (let i = 0; task && i < 90 && r?.state !== 'MERGED'; i++) {
    await sleep(poll)
    let s
    try {
      s = await wait(() => forgeApi(w, 'GET', task), { bounded: false })
    } catch (e) {
      if (e?.status === 404) break
      throw e
    }
    if (s?.task_status === 'SUCCESS') r = s.merge_result || { state: 'MERGED' }
  }
  for (let i = 0; r?.state !== 'MERGED' && i < 6; i++) {
    await sleep(poll)
    r = (await softWait(() => forgeApi(w, 'GET', base), { bounded: false })) || r
  }
  if (r?.state !== 'MERGED') throw new GitError('Bitbucket has not merged it yet: look on its page')
  return { ok: true, state: 'merged' }
}

// ---- Bitbucket Pipelines ----
// A pipeline and a step are known by uuid ({…}); a step is passed as "<pipeline uuid>~<step uuid>".
const BB_ID = /^\{[0-9a-f-]{8,64}\}$/i
const bbPipeId = (v) => {
  if (!BB_ID.test(String(v))) throw new GitError('bad pipeline id')
  return String(v)
}
const bbStepId = (v) => {
  const [p, st] = String(v).split('~')
  if (!BB_ID.test(p || '') || !BB_ID.test(st || '')) throw new GitError('bad step id')
  return { p, st }
}
/** A pipeline's or a step's state in the words the Pipelines tab uses. */
function bbPipeState(x) {
  const name = x?.name
  if (name === 'PENDING') return 'pending'
  if (name === 'IN_PROGRESS') return /HALTED|PAUSED/.test(x.stage?.name || '') ? 'manual' : 'running'
  if (name === 'COMPLETED' || x?.result) {
    const r = x.result?.name
    return r === 'SUCCESSFUL' ? 'passed' : r === 'FAILED' || r === 'ERROR' ? 'failed' : r === 'STOPPED' || r === 'EXPIRED' ? 'canceled' : r === 'NOT_RUN' ? 'skipped' : 'unknown'
  }
  if (name === 'PAUSED' || name === 'HALTED') return 'manual'
  return name ? String(name).toLowerCase() : 'unknown'
}
const BB_TRIGGER = { PUSH: 'push', MANUAL: 'web', SCHEDULE: 'schedule' }
const bbPipeUrl = (w, n) => `${w.web}/pipelines/results/${n}`
function bbCommitTitle(w, sha, repo, ctx, pendingWrites, stats, localTitles = null, startClearGen = cacheClearGen) {
  if (!sha) return Promise.resolve({ ok: true, title: '' })
  if (cacheClearGen !== startClearGen) return Promise.resolve({ ok: false, title: '' })
  const ck = ctx?.who && cache ? commitTitleKey(ctx, w.path, sha) : null
  if (ck) {
    const hit = cache.get(ck)
    if (hit !== null && typeof hit.value === 'string') return Promise.resolve({ ok: true, title: hit.value })
  }
  const sharedMap = ctx?.who ? commitTitleInFlight : localTitles
  const dedupeKey = ctx?.who ? ck || `${ctx.exec}|${ctx.host}|${ctx.who}|${w.path}|${sha}` : sha
  if (sharedMap?.has(dedupeKey)) return sharedMap.get(dedupeKey)
  if (stats) stats.reqs++
  const pr = forgeApi(w, 'GET', `/repositories/${w.path}/commit/${sha}`, { cwd: repo, ctx, startClearGen })
    .then(
      (c) => {
        if (cacheClearGen !== startClearGen) return { ok: false, title: '' }
        if (!c || typeof c !== 'object' || Array.isArray(c) || (typeof c.message !== 'string' && typeof c.summary?.raw !== 'string')) {
          return { ok: false, title: '' }
        }
        const title = String(c.message ?? c.summary?.raw ?? '').split('\n')[0]
        if (ck && pendingWrites) pendingWrites.push([ck, title])
        return { ok: true, title }
      },
      (e) => {
        if (isPipeAbortErr(e, 'git')) throw e
        return { ok: false, title: '' } // a failure is not remembered
      }
    )
    .finally(() => {
      if (sharedMap === commitTitleInFlight && commitTitleInFlight.get(dedupeKey) === pr) commitTitleInFlight.delete(dedupeKey)
    })
  if (sharedMap) sharedMap.set(dedupeKey, pr)
  return pr
}
function isValidBbSteps(steps) {
  return (
    Array.isArray(steps) &&
    steps.every(
      (s) =>
        s &&
        typeof s === 'object' &&
        !Array.isArray(s) &&
        typeof s.uuid === 'string' &&
        s.uuid.length > 0 &&
        s.state &&
        typeof s.state === 'object' &&
        !Array.isArray(s.state) &&
        typeof s.state.name === 'string' &&
        s.state.name.length > 0
    )
  )
}
async function bbPipelineSteps(w, repo, uuid, ctx, stats, startClearGen) {
  if (stats) stats.reqs++
  const r = await forgeApi(w, 'GET', `/repositories/${w.path}/pipelines/${encodeURIComponent(uuid)}/steps/?pagelen=100`, { cwd: repo, ctx, startClearGen })
  if (!r || typeof r !== 'object' || !isValidBbSteps(r.values)) {
    throw new GitError(`${w.host}: unexpected pipeline steps answer`)
  }
  return r.values
}

/** The Pipelines tab on Bitbucket: recent pipelines (all branches, one branch, or one commit). */
async function bitbucketPipelines(w, repo, { b, sha, n, details, ctx, stats, shouldStop, startBlockCount, startClearGen = cacheClearGen }) {
  if (cacheClearGen !== startClearGen) throw clearedError()
  if (shouldStop?.()) throw Object.assign(new Error('watch cancelled'), { watchCancelled: true })
  const q = ['sort=-created_on', `pagelen=${Math.min(100, n)}`, sha ? `target.commit.hash=${encodeURIComponent(sha)}` : b ? `target.branch=${encodeURIComponent(b)}` : ''].filter(Boolean).join('&')
  if (stats) stats.reqs++
  const r = await forgeApi(w, 'GET', `/repositories/${w.path}/pipelines/?${q}`, { cwd: repo, ctx, startClearGen })
  if (cacheClearGen !== startClearGen) throw clearedError()
  if (!r || typeof r !== 'object' || !Array.isArray(r.values) || r.values.some((x) => !x || typeof x !== 'object' || !x.uuid)) {
    throw new GitError(`${w.host}: unexpected pipelines answer`)
  }
  const list = r.values
  // the steps (the dots) and the commit's message, for the newest runs: a finished run never changes
  const extra = new Map()
  if (details) {
    if (cacheClearGen !== startClearGen) throw clearedError()
    if (shouldStop?.()) throw Object.assign(new Error('watch cancelled'), { watchCancelled: true })
    const projKey = pipeProjKey(w)
    const fetchStartActSeq = pipeActionSeqByProj.get(projKey) || 0
    drainPendingPipeDeletes(ctx, w)
    const startGen = cache?.gen ?? 0
    const pendingWrites = []
    const localTitles = new Map()
    let abortErr = null
    await pool(list.slice(0, 25), 6, async (x) => {
      if (abortErr) return
      if (cacheClearGen !== startClearGen) {
        abortErr ||= clearedError()
        return
      }
      if (shouldStop?.()) {
        abortErr ||= Object.assign(new Error('watch cancelled'), { watchCancelled: true })
        return
      }
      const rowState = bbPipeState(x.state)
      const isCompleted = x.state?.name === 'COMPLETED'
      const marker = x.completed_on ?? null
      const pk = ctx && cache ? pipeDetailKey(ctx, w.path, x.uuid) : null
      if (pk) {
        if (!isCompleted || isPipeRunning(rowState)) {
          cache.delete(pk)
        } else {
          const cached = cache.get(pk)?.value
          if (cached && cached.state === rowState && cached.marker === marker && cached.extra && isValidBbSteps(cached.extra.steps)) {
            extra.set(x.uuid, cached.extra)
            return
          }
          if (cached) cache.delete(pk)
        }
      }
      if (cacheClearGen !== startClearGen) {
        abortErr ||= clearedError()
        return
      }
      if (shouldStop?.()) {
        abortErr ||= Object.assign(new Error('watch cancelled'), { watchCancelled: true })
        return
      }
      const swallow = (e) => {
        if (isPipeAbortErr(e, 'git')) throw e
        return null
      }
      let steps, titleRes
      try {
        ;[steps, titleRes] = await Promise.all([
          bbPipelineSteps(w, repo, x.uuid, ctx, stats, startClearGen).catch(swallow),
          bbCommitTitle(w, x.target?.commit?.hash, repo, ctx, pendingWrites, stats, localTitles, startClearGen)
        ])
      } catch (e) {
        if (!abortErr) abortErr = e
        return
      }
      if (cacheClearGen !== startClearGen) {
        abortErr ||= clearedError()
        return
      }
      const e = { steps, title: titleRes?.title || '' }
      extra.set(x.uuid, e)
      if (pk && isValidBbSteps(steps) && titleRes?.ok && isCompleted && !isPipeRunning(rowState)) {
        pendingWrites.push([pk, { state: rowState, marker, extra: e }])
      }
    })
    if (abortErr) throw abortErr
    if (cacheClearGen !== startClearGen) throw clearedError()
    await flushPipeWrites(ctx, pendingWrites, startGen, projKey, fetchStartActSeq, startBlockCount, startClearGen)
  }
  if (cacheClearGen !== startClearGen) throw clearedError()
  return {
    kind: 'bitbucket',
    host: w.host,
    branch: b,
    web: `${w.web}/pipelines`,
    // Bitbucket runs a pipeline again as a whole, not one step or only the failed ones
    caps: { retryJob: false, retryFailed: false },
    items: list.map((x) => {
      const t = x.target || {}
      const e = extra.get(x.uuid)
      const pr = t.type === 'pipeline_pullrequest_target'
      return {
        id: x.uuid,
        name: `#${x.build_number}`,
        // a pipeline run by hand from the custom ones has a name; the others are named by the branch (shown already)
        title: t.selector?.type === 'custom' && t.selector.pattern ? `custom: ${t.selector.pattern}` : '',
        commitTitle: e?.title || '',
        state: bbPipeState(x.state),
        branch: pr ? t.source || '' : t.ref_name || '',
        tag: t.ref_type === 'tag',
        pr: pr ? t.pullrequest?.id || null : null,
        sha: t.commit?.hash || '',
        event: pr ? 'pull_request' : BB_TRIGGER[x.trigger?.name] || String(x.trigger?.name || '').toLowerCase(),
        by: bbWho(x.creator),
        byName: x.creator?.display_name || '',
        at: Date.parse(x.created_on) / 1000,
        finished: x.completed_on ? Date.parse(x.completed_on) / 1000 : null,
        duration: x.state?.name === 'COMPLETED' ? (x.duration_in_seconds ?? secs(x.created_on, x.completed_on)) : null,
        url: bbPipeUrl(w, x.build_number),
        ...(e?.steps ? { stages: e.steps.map((st) => ({ name: st.name || 'Step', state: bbPipeState(st.state), jobs: 1 })) } : {})
      }
    })
  }
}

/** The steps of one pipeline (Bitbucket's jobs), in order. */
async function bitbucketSteps(w, repo, id) {
  const startClearGen = cacheClearGen
  const uuid = bbPipeId(id)
  const ctx = await ctxFor(w, null, 'git', repo)
  const x = await forgeApi(w, 'GET', `/repositories/${w.path}/pipelines/${encodeURIComponent(uuid)}`, { cwd: repo, ctx, startClearGen })
  if (cacheClearGen !== startClearGen) throw clearedError()
  const rowState = bbPipeState(x?.state)
  const marker = x?.completed_on ?? null
  const pk = ctx && cache && x?.state?.name === 'COMPLETED' && !isPipeRunning(rowState) ? pipeDetailKey(ctx, w.path, uuid) : null
  const cached = pk ? cache.get(pk)?.value : null
  const validCached = cached && cached.state === rowState && cached.marker === marker && isValidBbSteps(cached.extra?.steps)
  if (pk && cached && !validCached) cache.delete(pk)
  const steps = validCached ? cached.extra.steps : await bbPipelineSteps(w, repo, uuid, ctx, undefined, startClearGen)
  return steps.map((st) => ({
    id: `${uuid}~${st.uuid}`,
    name: st.name || 'Step',
    stage: st.stage?.name || 'Steps',
    state: bbPipeState(st.state),
    duration: st.duration_in_seconds ?? secs(st.started_on, st.completed_on),
    url: `${bbPipeUrl(w, x?.build_number)}/steps/${st.uuid}`
  }))
}

/** The log of one step (last 400 KB). */
async function bitbucketStepLog(w, repo, id) {
  const { p, st } = bbStepId(id)
  const stepPath = `/repositories/${w.path}/pipelines/${encodeURIComponent(p)}/steps/${encodeURIComponent(st)}`
  const text = await forgeApi(w, 'GET', `${stepPath}/log`, { raw: true, accept: 'application/octet-stream', cwd: repo }).catch(async (e) => {
    if (e.status !== 404) throw e
    // 404: no log yet (the step has not started), or Bitbucket no longer gives it (a step that ran)
    const step = await forgeApi(w, 'GET', stepPath, { cwd: repo }).catch(() => null)
    if (!step?.started_on) return ''
    throw new GitError(`Bitbucket did not give this step's log (${e.message.replace(/^.*?: /, '')}). Open the step on Bitbucket to see it.`)
  })
  const clean = String(text || '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r(?!\n)/g, '\n')
  const max = 400_000
  return { log: clean.length > max ? clean.slice(-max) : clean, truncated: clean.length > max }
}

/** Run a pipeline again (same commit, same pipeline definition), or stop it. */
async function bitbucketPipelineAct(w, repo, id, action) {
  const uuid = bbPipeId(id)
  const P = `/repositories/${w.path}/pipelines/`
  if (action === 'cancel') {
    await forgeApi(w, 'POST', `${P}${encodeURIComponent(uuid)}/stopPipeline`, { cwd: repo })
    shortMemo.clear()
    schedulePipesRefresh(repo, w, 'git', uuid)
    return { ok: true }
  }
  if (action === 'retryJob' || action === 'retryFailed') throw new GitError('Bitbucket runs a pipeline again as a whole: use Retry all')
  if (action !== 'retry') throw new GitError('unknown pipeline action')
  const x = await forgeApi(w, 'GET', `${P}${encodeURIComponent(uuid)}`, { cwd: repo })
  const t = x?.target || {}
  const commit = t.commit?.hash ? { type: 'commit', hash: t.commit.hash } : undefined
  // named only as Bitbucket's own examples do (a custom pipeline, a pull request's): the others (default, branches,
  // tags) Bitbucket picks again from the same commit, and "default" with no pattern is not a selector it documents
  const selector = /^(custom|pull-requests)$/.test(t.selector?.type || '') && t.selector.pattern ? { type: t.selector.type, pattern: t.selector.pattern } : undefined
  const target =
    t.type === 'pipeline_pullrequest_target'
      ? { type: 'pipeline_pullrequest_target', source: t.source, destination: t.destination, ...(t.destination_commit?.hash ? { destination_commit: { hash: t.destination_commit.hash } } : {}), ...(commit ? { commit } : {}), ...(t.pullrequest?.id ? { pullrequest: { id: String(t.pullrequest.id) } } : {}), ...(selector ? { selector } : {}) }
      : t.type === 'pipeline_commit_target'
        ? { type: 'pipeline_commit_target', ...(commit ? { commit } : {}), ...(selector ? { selector } : {}) }
        : { type: 'pipeline_ref_target', ref_type: t.ref_type || 'branch', ref_name: t.ref_name, ...(commit ? { commit } : {}), ...(selector ? { selector } : {}) }
  if (target.type === 'pipeline_ref_target' && !target.ref_name) throw new GitError('Bitbucket did not say which branch this pipeline ran on')
  const r = await forgeApi(w, 'POST', P, { cwd: repo, body: { target } })
  shortMemo.clear()
  schedulePipesRefresh(repo, w, 'git', uuid)
  return { ok: true, id: r?.uuid || null }
}

/** The CI state of a commit on Bitbucket (Bitbucket Pipelines and other builds report there); undefined when it does not answer. */
async function bitbucketCommitCi(w, sha, cwd) {
  const r = await forgeApi(w, 'GET', `/repositories/${w.path}/commit/${sha}/statuses?pagelen=100`, { cwd }).catch(() => null)
  return r ? rollup((r.values || []).map((s) => s.state)) : undefined
}

/** Folders under each scan root (two levels deep) that hold a .git: repositories Orca does not list. */
function scanForRepos(roots) {
  const found = []
  const skip = /^(node_modules|\.git|\.hg|vendor|dist|build|target|\.venv|venv|\.cache)$/i
  const walk = (dir, depth) => {
    if (found.length >= 200) return
    let names
    try {
      names = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (names.some((n) => n.name === '.git')) return found.push(dir) // a repo: its own sub-folders are its business
    if (depth >= 2) return
    for (const n of names) if (n.isDirectory() && !skip.test(n.name) && !n.name.startsWith('.')) walk(path.join(dir, n.name), depth + 1)
  }
  for (const r of roots) if (r && existsSync(r)) walk(path.resolve(r), 0)
  return found
}

/**
 * What a folder is: a repository itself, or a plain folder with repositories inside (up to two levels
 * deep). Asked whenever the focus moves, so the answer is kept for a minute.
 */
const insideCache = new Map()
async function reposInside(dir) {
  const p = path.resolve(String(dir || ''))
  const hit = insideCache.get(p)
  if (hit && Date.now() - hit.at < 60_000) return hit.value
  let value
  try {
    const top = (await gitOnce(p, ['rev-parse', '--show-toplevel'], { timeout: 8000 })).trim()
    value = { path: p, isRepo: !!top, toplevel: top || null, children: [] }
  } catch {
    const found = existsSync(p) ? scanForRepos([p]).filter((c) => path.resolve(c) !== p) : []
    const children = await pool(found, 4, async (c) => {
      const branch = await gitOnce(c, ['branch', '--show-current'], { timeout: 8000 }).then((o) => o.trim(), () => '')
      return { path: c, name: path.relative(p, c).replace(/\\/g, '/'), branch }
    })
    value = { path: p, isRepo: false, toplevel: null, children: children.sort((a, b) => a.name.localeCompare(b.name)) }
  }
  remember(insideCache, p, { at: Date.now(), value }, 50)
  return value
}

/** Run fn over items, at most n at a time (many repos must not start many git processes at once). */
async function pool(items, n, fn) {
  const out = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++
      out[k] = await fn(items[k], k)
    }
  }))
  return out
}

/**
 * Orca's Project Groups (the sidebar's ORA, Journal, …): which group each registered repo is in comes
 * from `orca repo list`; the groups' names and order are read, read-only, from Orca's own profile
 * state. Either may be missing (another Orca version, no CLI): then repos are simply not grouped.
 */
let groupsCache = null
async function orcaGroups() {
  if (groupsCache && Date.now() - groupsCache.at < 60_000) return groupsCache.value
  const value = { byPath: new Map(), groups: new Map() }
  // tests: groups from a file, and never the person's own Orca data
  if (process.env.GITX_GROUPS_JSON || process.env.GITX_NO_BROWSER) {
    try {
      const t = JSON.parse(readFileSync(process.env.GITX_GROUPS_JSON, 'utf8'))
      for (const [p, id, order] of t.repos) value.byPath.set(path.resolve(p).toLowerCase(), { id, order })
      for (const g of t.groups) value.groups.set(g.id, g)
    } catch {}
    groupsCache = { at: Date.now(), value }
    return value
  }
  try {
    const r = await runProc(ORCA_BIN, ['repo', 'list', '--json'], { timeout: 15_000 })
    for (const repo of JSON.parse(r.stdout)?.result?.repos || [])
      if (repo.path && repo.projectGroupId) value.byPath.set(path.resolve(repo.path).toLowerCase(), { id: repo.projectGroupId, order: repo.projectGroupOrder ?? 0 })
  } catch {}
  if (value.byPath.size) {
    try {
      const { DatabaseSync } = await import('node:sqlite')
      // Orca does not pass APPDATA to plugin workers: the usual places, from the home folder
      const bases = [process.env.APPDATA, path.join(os.homedir(), 'AppData', 'Roaming'), path.join(os.homedir(), 'Library', 'Application Support'), process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')].filter(Boolean)
      const roots = [...new Set(bases.flatMap((b) => [path.join(b, 'orca'), path.join(b, 'Orca')]))] // Windows, macOS, Linux; either spelling
      for (const root of roots) {
        const dir = path.join(root, 'profiles')
        if (!existsSync(dir)) continue
        for (const prof of readdirSync(dir)) {
          const file = path.join(dir, prof, 'profile-state.db')
          if (!existsSync(file)) continue
          const db = new DatabaseSync(file, { readOnly: true })
          try {
            const row = db.prepare("select payload from profile_state_documents where domain = 'projectGroups'").get()
            for (const g of JSON.parse(row?.payload || '[]')) if (g?.id && !value.groups.has(g.id)) value.groups.set(g.id, { id: g.id, name: String(g.name || ''), order: g.tabOrder ?? 0 })
          } finally {
            db.close()
          }
        }
      }
    } catch (e) {
      value.error = String(e.message || e).slice(0, 300)
    }
  }
  groupsCache = { at: Date.now(), value }
  return value
}

// ---------- tags on several repositories at once (Repo Overview) ----------
const TAG_PATTERN = /^[\w.*/-]{1,80}$/
/** The tag naming patterns these repositories use (v*, dev_v*, uat_v*…), most used first. */
async function tagPatterns(repos) {
  const count = new Map()
  await pool(repos, 4, async (r) => {
    const out = await inRepo(r, (p) => gitOnce(p, ['tag', '--list', '--sort=-creatordate'], { timeout: 15_000 })).catch(() => '')
    const seen = new Set()
    for (const t of out.split('\n').slice(0, 300)) {
      const m = t.trim().match(/^(.*?)\d+(?:\.\d+)*(.*)$/)
      if (!m || m[2]) continue // only names that end in a version
      const p = m[1] + '*'
      if (!seen.has(p)) seen.add(p), count.set(p, (count.get(p) || 0) + 1)
    }
  })
  return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([pattern, repos]) => ({ pattern, repos }))
}
/** The next version after a tag: its last number goes up by one (dev_v1.4.2 → dev_v1.4.3). */
function nextTag(latest, pattern) {
  if (!latest) return pattern.includes('*') ? pattern.replace('*', '1.0.0') : ''
  const m = latest.match(/^(.*?)(\d+)(\D*)$/)
  return m ? `${m[1]}${+m[2] + 1}${m[3]}` : ''
}
/**
 * For each repository: the newest tag matching the pattern, the commit the new tag would go on (the
 * branch as the remote has it, the checked-out commit, or the newest tag of another pattern), and
 * whether that commit already carries a tag of this pattern (nothing to do then).
 */
// "the branch as pushed": fetched from origin first, so the tag goes on what origin has now (kept a
// minute per repo and branch, so changing the pattern or a row does not fetch again)
const tagFetched = new Map()
async function fetchBranch(repo, branch) {
  const key = `${repo}|${branch}`
  const hit = tagFetched.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.p
  const p = (async () => {
    const remote = await defaultRemote(repo).catch(() => null)
    if (!remote) return null
    // one fetch: the branch as origin has it, and origin's tags (never overwriting a local one)
    await git(repo, ['fetch', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`, 'refs/tags/*:refs/tags/*'], { timeout: 45_000 })
    return null
  })().catch((e) => String(e.message || e).split('\n')[0])
  remember(tagFetched, key, { at: Date.now(), p }, 200)
  return p
}

async function tagPlan({ repos = [], pattern, base = {}, branches = {}, fetch = false } = {}) {
  if (!TAG_PATTERN.test(String(pattern || ''))) throw new GitError('Pick a tag pattern like v* or dev_v*')
  // branches: { repo: branch } picks a branch per repository (the tag window's per-row choice)
  for (const b of Object.values(branches)) req(b, 'branch')
  if (base.kind === 'tag' && !TAG_PATTERN.test(String(base.pattern || ''))) throw new GitError('Pick the pattern of the tag to start from')
  if (base.kind === 'branch') req(base.name, 'branch')
  // each repository where it is (a locator: on its server); the row names it as the panel does
  const rows = await pool(repos.slice(0, 100), 4, (named) => inRepo(named, async (repo) => {
    const g = (args) => gitOnce(repo, args, { timeout: 15_000 }).then((o) => o.trim(), () => '')
    const row = { repo: named, name: hpath().basename(repo) }
    const base_ = branches[named] ? { kind: 'branch', name: branches[named] } : base
    try {
      const tags = (await g(['tag', '--list', pattern, '--sort=-v:refname'])).split('\n').filter(Boolean)
      row.latest = tags[0] || null
      row.latestHash = row.latest ? (await g(['rev-list', '-n1', row.latest])).slice(0, 40) : null
      // where the new tag goes
      if (base_.kind === 'branch' && fetch) {
        const err = await fetchBranch(repo, base_.name)
        if (err) row.fetchError = err // the branch as last fetched is used; the row says so
        // origin's tags came with that fetch: the newest one again
        const tags2 = (await g(['tag', '--list', pattern, '--sort=-v:refname'])).split('\n').filter(Boolean)
        row.latest = tags2[0] || null
        row.latestHash = row.latest ? (await g(['rev-list', '-n1', row.latest])).slice(0, 40) : null
      }
      if (base_.kind === 'branch') {
        const remote = await defaultRemote(repo).catch(() => null)
        const remoteRef = remote ? `refs/remotes/${remote}/${base_.name}` : null
        row.at = remoteRef && (await g(['rev-parse', '--verify', '-q', remoteRef])) ? `${remote}/${base_.name}` : (await g(['rev-parse', '--verify', '-q', `refs/heads/${base_.name}`])) ? base_.name : null
        if (!row.at) throw new GitError(`no branch ${base_.name}`)
      } else if (base_.kind === 'tag') {
        row.at = (await g(['tag', '--list', base_.pattern, '--sort=-v:refname'])).split('\n').filter(Boolean)[0] || null
        if (!row.at) throw new GitError(`no tag like ${base_.pattern}`)
      } else row.at = (await g(['branch', '--show-current'])) || 'HEAD' // the checked-out branch, by name
      row.hash = await g(['rev-list', '-n1', row.at])
      if (!row.hash) throw new GitError(`cannot read ${row.at}`)
      row.subject = await g(['log', '-1', '--format=%s', row.hash])
      // already done: that commit carries a tag of this pattern
      row.already = (await g(['tag', '--points-at', row.hash, '--list', pattern])).split('\n').filter(Boolean)
      row.next = row.already.length ? '' : nextTag(row.latest, pattern)
      row.remote = await defaultRemote(repo).catch(() => null)
    } catch (e) {
      row.error = String(e.message || e).split('\n')[0]
    }
    return row
  }))
  return { rows }
}
/** Create (and push) the tags one repository after another, 4 at a time; each says how it went. */
async function tagApply({ items = [], push = true, message = '' } = {}) {
  return pool(items.slice(0, 100), 4, (item) => inRepo(String(item?.repo || ''), async (repo) => {
    const it = { ...item, repo }
    try {
      const name = req(it.name, 'tag name')
      if (!/^[\w.\/-]{1,120}$/.test(name) || name.includes('..')) throw new GitError(`${name} is not a valid tag name`)
      const hash = req(it.hash, 'commit')
      if (!/^[0-9a-f]{7,40}$/i.test(hash)) throw new GitError('bad commit')
      const exists = (await gitOnce(it.repo, ['tag', '--list', name], { timeout: 15_000 })).trim()
      if (exists) throw new GitError(`${name} already exists`)
      await git(it.repo, message ? ['tag', '-a', '-m', String(message), name, hash] : ['tag', name, hash])
      let pushed = false
      if (push) {
        const remote = await defaultRemote(it.repo).catch(() => null)
        if (remote) {
          await git(it.repo, ['push', remote, `refs/tags/${name}`], net)
          pushed = true
        }
      }
      return { repo: item.repo, name, ok: true, pushed }
    } catch (e) {
      return { repo: item.repo, name: it.name, ok: false, error: String(e.message || e).split('\n').slice(-2).join(' ') }
    }
  }))
}

/**
 * Every repository at once: Orca's workspaces (on this computer and on SSH hosts), the repos inside the
 * scanned folders, and, with `servers`, the ones found on the servers. A row's path is a locator when
 * the repo is on a server; its git runs there.
 */
async function reposOverview(workspaces, scan, { servers = true } = {}) {
  const rows = new Map()
  // on a server, paths are told apart by case (Linux); on this computer they are not (Windows, macOS)
  const key = (p) => (isLocator(p) ? String(p).replace(/\/+$/, '') : path.resolve(p).toLowerCase())
  const onServer = (w) => (w.host ? { host: w.host, hostLabel: w.hostLabel || w.host } : {})
  for (const w of workspaces) {
    if (!((w.kind === 'worktree' || w.kind === 'folder' || !w.kind) && w.path)) continue
    // a folder that is not a repository: the repositories inside it instead (ABC → A, B, C)
    if (!w.repoName && !isLocator(w.path)) {
      const inside = await reposInside(w.path).catch(() => null)
      if (inside && !inside.isRepo && inside.children.length) {
        for (const c of inside.children) if (!rows.has(key(c.path))) rows.set(key(c.path), { path: c.path, name: path.basename(c.path), workspace: w.name || '', main: true, source: 'folder', folder: path.basename(w.path) })
        continue
      }
    }
    rows.set(key(w.path), { path: w.path, name: w.repoName || path.posix.basename(String(w.path).replace(/\\/g, '/')), workspace: w.name || '', main: w.main !== false, source: 'orca', ...onServer(w) })
  }
  const roots = String(scan || '').split(/[;\n]/).map((x) => x.trim()).filter(Boolean)
  for (const p of scanForRepos(roots)) if (!rows.has(key(p))) rows.set(key(p), { path: p, name: path.basename(p), workspace: '', main: true, source: 'scan' })
  // the projects found on the servers (Servers… in the repository menu): what is known now, no waiting
  if (servers)
    for (const x of (await serverRepos({ wait: 0 }).catch(() => ({ repos: [] }))).repos)
      if (!rows.has(key(x.path))) rows.set(key(x.path), { path: x.path, name: x.name, workspace: '', main: true, source: 'server', ...onServer(x) })
  const list = [...rows.values()]
  // each row's git runs where the repo is: this computer or its server (the server's shared ssh connection)
  await pool(list, 4, (r) => inRepo(r.path, async (rp) => {
    try {
      const st = await status(rp, { untracked: 'normal' })
      Object.assign(r, {
        toplevel: st.toplevel,
        branch: st.branch,
        detached: !st.branch,
        oid: (st.oid || '').slice(0, 7),
        upstream: st.upstream,
        ahead: st.ahead,
        behind: st.behind,
        changes: st.filesTotal ?? st.files.length,
        conflicts: st.files.filter((f) => f.conflict).length,
        state: st.state || null,
        stashes: st.stashCount || 0
      })
      const where = await repoWhere(rp)
      if (where) Object.assign(r, { remote: where.path, remoteHost: where.host })
      // the newest tag (by when it was made), shown on the row
      const t = (await gitOnce(rp, ['for-each-ref', 'refs/tags', '--sort=-creatordate', '--count=1', '--format=%(refname:short)%09%(creatordate:unix)'], { timeout: 8000 }).catch(() => '')).trim()
      if (t) [r.tag, r.tagAt] = [t.split('	')[0], +t.split('	')[1] || null]
    } catch (e) {
      r.error = String(e.message || e).split('\n')[0].slice(0, 200)
    }
  }))
  // one row per folder git knows (two workspaces of the same folder are one repo)
  const seen = new Set()
  const out = list.filter((r) => !r.toplevel || (seen.has(key(r.toplevel)) ? false : seen.add(key(r.toplevel))))
  // the Orca Project Group of each: by its repository (a worktree finds it through its shared .git),
  // or by the registered folder it sits in (A inside the folder project ABC)
  const { byPath, groups } = await orcaGroups()
  // a server's repos are grouped under the server, after Orca's groups
  for (const r of out) if (r.host) r.group = { id: `server:${r.host}`, name: r.hostLabel, server: true, order: 1e8, repoOrder: 0 }
  if (byPath.size) {
    await pool(out.filter((r) => !r.host), 4, async (r) => {
      const common = await gitOnce(r.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 8000 }).then((o) => o.trim(), () => '')
      const main = common ? path.dirname(common.replace(/[\\/]+$/, '')) : r.path
      const cands = [main, r.path].map((p) => path.resolve(p).toLowerCase())
      let hit = cands.map((c) => byPath.get(c)).find(Boolean)
      if (!hit) for (const [p, g] of byPath) if (cands.some((c) => c.startsWith(p + path.sep))) hit = g
      if (hit) r.group = { id: hit.id, name: groups.get(hit.id)?.name || '', order: groups.get(hit.id)?.order ?? 999, repoOrder: hit.order }
    })
  }
  return { repos: out, roots, grouped: byPath.size > 0, servers: out.some((r) => r.host) }
}

/** Where the open repository's main remote lives, or null. */
async function repoWhere(repo) {
  if (!repo) return null
  try {
    const r = await defaultRemote(repo)
    return r ? await remoteWhere(repo, r) : null
  } catch {
    return null
  }
}

/**
 * May I merge into this merge request's target? GitLab: my access level in the project (Developer
 * and up), against who may merge into a protected target; GitHub: push access to the repository.
 * Cached per project under kind 'perm' for 24 hours; deduplicated in flight per project.
 */
const CI_RECHECK_MS = 15 * 60_000
const PERM_TTL_MS = 24 * 3600_000
const permInFlight = new Map() // cacheKey -> Promise<value>
const extrasRefreshInFlight = new Map() // loginPrefix -> Promise
const lastRepoByHost = new Map() // exec|host -> repo path
const inboxExecsByHost = new Map() // serviceHost -> Set<exec>
function recordInboxExec(exec, host) {
  if (!exec || !host) return
  const sh = serviceHost(host)
  let set = inboxExecsByHost.get(sh)
  if (!set) {
    set = new Set()
    inboxExecsByHost.set(sh, set)
  }
  set.add(exec)
}
function mrRecordKey(ctx, it) {
  return cacheKey({ exec: ctx.exec, host: ctx.host, who: ctx.who, kind: 'mr', id: it.url })
}
function permRecordKey(ctx, it) {
  return cacheKey({ exec: ctx.exec, host: ctx.host, who: ctx.who, kind: 'perm', id: it.provider === 'gitlab' ? String(it.projectId) : String(it.repo) })
}
function mrDue(it, record, t = now()) {
  if (!record) return { approvals: true, ci: true }
  const itemUpdated = Number.isFinite(it.updated) ? it.updated : null
  const itemHead = it.head || null
  const prevApUpdated = 'approvalsUpdated' in record ? record.approvalsUpdated : record.updated
  const prevCiUpdated = 'ciUpdated' in record ? record.ciUpdated : record.updated
  const approvals = prevApUpdated == null || itemUpdated !== prevApUpdated
  const ciRunning = record.ci === 'running' || record.ci === 'pending'
  const headChanged = itemHead ? record.head == null || itemHead !== record.head : prevCiUpdated == null || itemUpdated !== prevCiUpdated
  const ciTimedOut = typeof record.ciAt !== 'number' || t - record.ciAt >= CI_RECHECK_MS
  const ci = ciRunning || headChanged || ciTimedOut
  return { approvals, ci }
}
function evalPerm(it, v) {
  if (!v) return null
  if (it.provider !== 'gitlab') return v.push
  const rx = (n) => new RegExp('^' + n.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
  const rule = (v.protected || []).find((b) => it.target && rx(b.name).test(it.target))
  return v.level >= (rule ? rule.merge : 30)
}
async function fetchPermValue(it, ctx, startClearGen) {
  const { w, via } = await itemTarget(it, ctx)
  if (w.kind === 'bitbucket') {
    const r = await forgeApi(w, 'GET', `/user/permissions/repositories?q=${encodeURIComponent(`repository.full_name="${w.path}"`)}`, { ctx, startClearGen }).catch(() => null)
    const perm = r?.values?.[0]?.permission
    return r ? { push: perm === 'write' || perm === 'admin' } : null
  }
  if (w.kind === 'github') {
    const repo = await forgeCall(w, via, 'GET', `/repos/${w.path}`, undefined, undefined, ctx, undefined, undefined, startClearGen).catch(() => null)
    return repo?.permissions ? { push: !!(repo.permissions.push || repo.permissions.admin || repo.permissions.maintain) } : null
  }
  const project = String(it.projectId)
  let protFailed = false
  const [proj, prot] = await Promise.all([
    gitlabGet(w, via, `projects/${project}`, { ctx, startClearGen }).catch(() => null),
    gitlabGet(w, via, `projects/${project}/protected_branches?per_page=100`, { ctx, startClearGen }).catch((e) => {
      if (e?.status === 403 || e?.status === 404) return []
      protFailed = true
      return null
    })
  ])
  if (!proj || protFailed || !Array.isArray(prot)) return null
  const p = proj.permissions || {}
  const level = Math.max(p.project_access?.access_level || 0, p.group_access?.access_level || 0)
  return { level, protected: prot.map((b) => ({ name: b.name, merge: Math.min(...(b.merge_access_levels || []).map((m) => m.access_level ?? 40).filter((x) => x > 0), 99) })) }
}
async function canMergeIn(it, ctx, batchPerms = null, startClearGen = cacheClearGen) {
  if (cacheClearGen !== startClearGen) return null
  if (!cacheOff() && cache && ctx) {
    const pk = permRecordKey(ctx, it)
    const entry = cache.get(pk)
    if (entry && entry.value && now() - entry.at < PERM_TTL_MS) {
      return evalPerm(it, entry.value)
    }
    let p = permInFlight.get(pk)
    if (!p) {
      const startGen = cache.gen
      p = fetchPermValue(it, ctx, startClearGen)
        .then(async (value) => {
          if (value && !stopped && !cacheOff() && cache && cacheClearGen === startClearGen && !hostBlocked(ctx) && (await cliIdentityStillMatches(ctx)) && cacheClearGen === startClearGen) {
            cache.set(pk, value, { at: now(), gen: startGen })
          }
          return value
        })
        .finally(() => {
          if (permInFlight.get(pk) === p) permInFlight.delete(pk)
        })
      permInFlight.set(pk, p)
    }
    const value = await p
    if (cacheClearGen !== startClearGen) return null
    return evalPerm(it, value || entry?.value || null)
  }
  const localKey = `${it.provider}|${it.host}|${it.provider === 'gitlab' ? it.projectId : it.repo}`
  if (batchPerms) {
    let p = batchPerms.get(localKey)
    if (!p) {
      p = fetchPermValue(it, ctx, startClearGen)
      batchPerms.set(localKey, p)
    }
    return evalPerm(it, await p)
  }
  return evalPerm(it, await fetchPermValue(it, ctx, startClearGen))
}

/** A status bar tooltip within Orca's 256 characters: whole lines while they fit, then "…and N more". */
function barTip(lines, last) {
  const out = []
  let used = last.length + 1
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k].length > 70 ? lines[k].slice(0, 69) + '…' : lines[k]
    const more = `…and ${lines.length - k} more`
    if (used + l.length + 1 + (k < lines.length - 1 ? more.length + 1 : 0) > 256) {
      out.push(more)
      break
    }
    out.push(l)
    used += l.length + 1
  }
  return [...out, last].join('\n').slice(0, 256)
}

/** Where the repositories open in Orca live (host and project), kept for five minutes. */
let remotesCache = null
async function orcaRemotes(orca) {
  if (remotesCache && Date.now() - remotesCache.at < 5 * 60_000) return remotesCache.value
  const ws = (await listWorkspaces(orca).catch(() => [])).filter((w) => w.path && (!w.hostId || w.hostId === 'local'))
  const seen = new Set()
  const value = []
  const { byPath, groups } = await orcaGroups().catch(() => ({ byPath: new Map(), groups: new Map() }))
  const found = await pool(ws, 4, async (w) => {
    const where = await repoWhere(w.path)
    if (!where) return null
    // its Orca Project Group: by the repository it belongs to (a worktree through its shared .git)
    let group = null
    if (byPath.size) {
      const common = await gitOnce(w.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 8000 }).then((o) => o.trim(), () => '')
      const main = path.resolve(common ? path.dirname(common.replace(/[\\/]+$/, '')) : w.path).toLowerCase()
      let hit = byPath.get(main) || byPath.get(path.resolve(w.path).toLowerCase())
      if (!hit) for (const [p, g] of byPath) if (main.startsWith(p + path.sep)) hit = g
      if (hit) group = { id: hit.id, name: groups.get(hit.id)?.name || '', order: groups.get(hit.id)?.order ?? 999, repoOrder: hit.order }
    }
    return { kind: where.kind, host: where.host, path: where.path, group }
  })
  for (const w of found) if (w && !seen.has(`${w.host}|${w.path}`)) seen.add(`${w.host}|${w.path}`), value.push(w)
  // nothing found (Orca not ready yet, as right after the plugin starts): asked again next time
  if (value.length) remotesCache = { at: Date.now(), value }
  return value
}

function reviewsList(orca, repo, opts = {}) {
  return reviewsListUncached(orca, repo, opts)
}

function computeRefreshedHosts(track, prevFailedHosts = null, prevDirectHosts = null) {
  const out = new Set()
  for (const sh of track.signedInHosts) {
    if (track.failedHosts.has(sh) || prevFailedHosts?.has(sh)) continue
    if (cacheOff() || track.directRefreshedHosts.has(sh) || prevDirectHosts?.has(sh)) {
      out.add(sh)
      continue
    }
    let hm = null
    for (const entry of track.hostMeta.values()) {
      if (entry.host === sh) {
        hm = entry
        break
      }
    }
    if (!hm || !hm.allKeys.length) continue
    if (hm.ctx && hostBlocked(hm.ctx)) continue
    const expectedKeys = hm.allKeys.filter((k) => !listDeniedErrors.has(k) && !listColdErrors.has(k))
    if (expectedKeys.length > 0 && expectedKeys.every((k) => refreshedKeysSinceStart.has(k) && !cache?.get(k)?.failed)) {
      out.add(sh)
    }
  }
  return out
}

async function reviewsListSettled(orca, repo, opts = {}) {
  const startClearGen = cacheClearGen
  const track = makeTracker()
  const answer = await reviewsListUncached(orca, repo, { ...opts, _track: track })
  const pending = [...track.refreshes, ...track.extrasRefreshes]
  if (pending.length === 0) {
    answerRefreshedHosts.set(answer, computeRefreshedHosts(track))
    answerHostOrder.set(answer, track.hostOrder)
    return { answer, settled: Promise.resolve(answer) }
  }
  const settled = Promise.allSettled(pending).then(async () => {
    if (stopped || cacheClearGen !== startClearGen) {
      answerRefreshedHosts.set(answer, new Set())
      return answer
    }
    const finalTrack = makeTracker()
    const finalAnswer = await reviewsListUncached(orca, repo, { ...opts, fresh: false, _composeOnly: true, _track: finalTrack })
    if (track.directRefreshedHosts.size) {
      const existingUrls = new Set(finalAnswer.items.map((i) => i.url))
      for (const it of answer.items) {
        if (track.directRefreshedHosts.has(serviceHost(it.host)) && !existingUrls.has(it.url)) {
          finalAnswer.items.push(it)
          existingUrls.add(it.url)
        }
      }
      finalAnswer.items.sort((a, b) => b.updated - a.updated)
    }
    answerRefreshedHosts.set(finalAnswer, computeRefreshedHosts(finalTrack, track.failedHosts, track.directRefreshedHosts))
    answerHostOrder.set(finalAnswer, track.hostOrder)
    return finalAnswer
  })
  return { answer, settled }
}

async function forceRefreshHost(w, { afterActionSeq = 0 } = {}) {
  if (cacheOff() || !ORCA || !w) return
  const sh = serviceHost(w.host)
  const repo = lastRepoByHost.get(`${execKey()}|${sh}`) || undefined
  await reviewsListUncached(ORCA, repo, { fresh: true, _onlyHost: sh, _fallbackHost: w, _notifyOnExtrasChange: true, _afterActionSeq: afterActionSeq })
}

function scheduleRefreshHost(w, it, via) {
  if (cacheOff() || !ORCA || !w || stopped) return
  const afterActionSeq = ++forceFetchSeq
  const p = (async () => {
    if (cache && it?.url) {
      const actCtx = await ctxFor(w, null, via).catch(() => null)
      if (actCtx) cache.delete(mrRecordKey(actCtx, it))
    }
    await forceRefreshHost(w, { afterActionSeq })
  })().catch(() => {})
  trackPoll(p)
}

function applyStoredExtras(items, ctxByHost) {
  if (cacheOff() || !cache) return
  for (const it of items) {
    const ctx = ctxByHost.get(serviceHost(it.host)) || null
    if (!ctx) continue
    const mrEntry = cache.get(mrRecordKey(ctx, it))
    if (mrEntry?.value) {
      const rec = mrEntry.value
      if ('ci' in rec) it.ci = rec.ci
      if ('ciFinishedAt' in rec) it.ciFinishedAt = rec.ciFinishedAt
      if (rec.approvals && it.provider !== 'bitbucket') Object.assign(it, rec.approvals)
    }
    const permEntry = cache.get(permRecordKey(ctx, it))
    if (permEntry?.value) it.canMerge = evalPerm(it, permEntry.value)
  }
}

async function fetchExtrasForItems(targetItems, ctxByHost, { notifyOnChange = false, startClearGen = cacheClearGen } = {}) {
  if (cacheClearGen !== startClearGen) return
  let changed = false
  const batchPerms = new Map()
  await Promise.all(
    targetItems
      .filter((it) => it.state === 'open' || it.recent)
      .slice(0, 40)
      .map(async (it) => {
        if (cacheClearGen !== startClearGen) return
        const ctx = ctxByHost.get(serviceHost(it.host)) || null
        if (ctx && hostBlocked(ctx)) return
        const useCache = !cacheOff() && !!cache && !!ctx
        const mk = useCache ? mrRecordKey(ctx, it) : null
        const startGen = useCache ? cache.gen : 0
        const rec = useCache ? cache.get(mk)?.value || null : null
        const need = useCache ? mrDue(it, rec) : { approvals: true, ci: true }
        const bbApprovals = it.provider === 'bitbucket' ? (it.approvedCount == null ? null : { myApproved: !!it.myApproved, approvedCount: it.approvedCount, approvalsRequired: null }) : null
        const needApprovalsReq = it.provider !== 'bitbucket' && need.approvals

        const [ciRes, apRes] = await Promise.all([
          need.ci
            ? reviewCi(it, ctx, startClearGen).then(
                (r) => ({ ok: true, ci: r?.ci ?? null, ciFinishedAt: r?.ciFinishedAt ?? null }),
                () => ({ ok: false })
              )
            : Promise.resolve({ ok: false, skipped: true }),
          needApprovalsReq
            ? reviewApprovals(it, ctx, startClearGen).then(
                (ap) => ({ ok: true, ap: ap || null }),
                () => ({ ok: false })
              )
            : Promise.resolve({ ok: false, skipped: true })
        ])
        if (cacheClearGen !== startClearGen) return

        const ci = need.ci ? (ciRes.ok ? ciRes.ci : rec ? rec.ci : null) : rec ? rec.ci : null
        const ciAt = need.ci ? (ciRes.ok ? now() : rec ? rec.ciAt : null) : rec ? rec.ciAt : null
        const ciFinishedAt = need.ci ? (ciRes.ok ? ciRes.ciFinishedAt : rec ? rec.ciFinishedAt : null) : rec ? rec.ciFinishedAt : null
        const approvals = it.provider === 'bitbucket' ? bbApprovals : needApprovalsReq ? (apRes.ok ? apRes.ap : rec ? rec.approvals : null) : rec ? rec.approvals : null
        const itemUpdated = Number.isFinite(it.updated) ? it.updated : null
        const itemHead = it.head || null
        const prevApUpdated = rec ? ('approvalsUpdated' in rec ? rec.approvalsUpdated : rec.updated) : null
        const prevCiUpdated = rec ? ('ciUpdated' in rec ? rec.ciUpdated : rec.updated) : null
        const approvalsUpdated = it.provider === 'bitbucket' ? itemUpdated : !needApprovalsReq ? prevApUpdated : apRes.ok ? itemUpdated : prevApUpdated
        const ciUpdated = !need.ci ? prevCiUpdated : ciRes.ok ? itemUpdated : prevCiUpdated
        const updated = approvalsUpdated
        const head = !need.ci ? (rec ? rec.head : itemHead) : ciRes.ok ? itemHead : rec ? rec.head : null

        it.ci = ci
        it.ciFinishedAt = ciFinishedAt
        if (approvals && it.provider !== 'bitbucket') Object.assign(it, approvals)

        const shouldWrite = (need.ci && ciRes.ok) || (needApprovalsReq && apRes.ok) || (it.provider === 'bitbucket' && (!rec || ciRes.ok))
        if (useCache && !stopped && cacheClearGen === startClearGen && !hostBlocked(ctx) && shouldWrite && (await cliIdentityStillMatches(ctx)) && cacheClearGen === startClearGen) {
          const nextRec = { updated, approvalsUpdated, ciUpdated, head, approvals, ci, ciAt, ciFinishedAt }
          if (!rec || rec.ci !== nextRec.ci || rec.ciFinishedAt !== nextRec.ciFinishedAt || JSON.stringify(rec.approvals) !== JSON.stringify(nextRec.approvals)) {
            changed = true
          }
          cache.set(mk, nextRec, { at: now(), gen: startGen })
        }
      })
  )
  if (cacheClearGen !== startClearGen) return
  await pool(
    targetItems.filter((it) => it.state === 'open').slice(0, 80),
    4,
    async (it) => {
      if (cacheClearGen !== startClearGen) return
      const ctx = ctxByHost.get(serviceHost(it.host)) || null
      if (ctx && hostBlocked(ctx)) return
      const prev = it.canMerge
      it.canMerge = await canMergeIn(it, ctx, batchPerms, startClearGen).catch(() => it.canMerge ?? null)
      if (prev !== undefined && prev !== it.canMerge) changed = true
    }
  )
  if (cacheClearGen !== startClearGen) return
  if (notifyOnChange && changed) {
    for (const ctx of ctxByHost.values()) {
      if (ctx) inboxChanged(ctx)
    }
  }
}

async function reviewsListUncached(orca, repo, { page = 1, mergedOnly = false, merged = mergedOnly, fresh = false, _track = null, _composeOnly = false, _onlyHost = null, _fallbackHost = null, _fromPoll = false, _notifyOnExtrasChange = false, _afterActionSeq = 0 } = {}) {
  const startClearGen = cacheClearGen
  const where = await repoWhere(repo)
  const items = []
  const errors = []
  const refusedHosts = []
  let moreMerged = false
  let mergedTotal = null
  const track = _track || makeTracker()
  const others = await orcaRemotes(orca).catch(() => []) // the repos open in Orca: their open ones, and their merged ones for All
  let hosts = await forgeHosts(orca, where)
  if (_fallbackHost && !hosts.some((x) => serviceHost(x.host) === serviceHost(_fallbackHost.host))) {
    hosts = [...hosts, { ..._fallbackHost, path: '' }]
  }
  if (_onlyHost) hosts = hosts.filter((x) => serviceHost(x.host) === _onlyHost)
  const install = canInstall()
  const exec = execKey()
  if (where) recordInboxExec(exec, where.host)
  if (repo && where) lastRepoByHost.set(`${exec}|${serviceHost(where.host)}`, repo)
  // via: 'gh' | 'glab' (the CLI is signed in) or 'git' (the saved Git login), null when neither
  const providers = (await Promise.all(
    hosts.map(async (h) => {
      const cli = cliFor(h.kind)
      const sh = serviceHost(h.host)
      const hint = !cacheOff() ? viaHints.get(`${exec}|${sh}`) || null : null
      if (hint === 'cli' && cli) {
        if (!_composeOnly) refreshViaHint(h, repo, 'cli')
        return { provider: h.kind, host: h.host, cli: setupName(h.kind), installed: true, signedIn: true, via: cli, canInstall: false, _h: h }
      }
      if (hint === 'git') {
        const login = await hasGitLogin(h, repo)
        if (login) {
          if (cli && !_composeOnly) refreshViaHint(h, repo, 'git')
          return { provider: h.kind, host: h.host, cli: setupName(h.kind), installed: true, signedIn: true, via: 'git', canInstall: false, _h: h }
        }
      }
      if (_composeOnly) {
        const login = await hasGitLogin(h, repo)
        return { provider: h.kind, host: h.host, cli: setupName(h.kind), installed: !cli, signedIn: login, via: login ? 'git' : null, canInstall: false, _h: h }
      }
      let cliHoldErr = null
      const [inst, cliIn] = await Promise.all([
        installed(cli),
        cliSignedIn(h.kind, h.host).catch((e) => {
          if (e instanceof HoldError) {
            cliHoldErr = e
            return false
          }
          return false
        })
      ])
      const login = !cliIn && (await hasGitLogin(h, repo))
      if (cliHoldErr && !login) {
        return { provider: h.kind, host: h.host, cli: setupName(h.kind), installed: true, signedIn: true, via: cli, canInstall: false, _h: h, _holdErr: cliHoldErr }
      }
      const route = cliIn ? 'cli' : login ? 'git' : null
      if (!cacheOff() && route) saveViaHint(exec, sh, route)
      return { provider: h.kind, host: h.host, cli: setupName(h.kind), installed: cli ? inst : true, signedIn: cliIn || login, via: cliIn ? cli : login ? 'git' : null, canInstall: cli ? await install : false, _h: h }
    })
  )).filter((p, _, all) => !(p._h.implied && !p.signedIn && all.length > 1)) // no "Connect github.com" for someone whose repositories are all elsewhere (Bitbucket, GitLab)
  const ctxByHost = new Map()
  const bbBefore = new Map()
  for (const p of providers) {
    if (p.signedIn) {
      const sh = serviceHost(p.host)
      track.signedInHosts.add(sh)
      recordInboxExec(exec, sh)
    }
  }
  await Promise.all(
    providers
      .filter((p) => p.signedIn)
      .map(async (p) => {
        const sh = serviceHost(p.host)
        const via = p.via === 'git' ? 'git' : 'cli'
        const ctx = cacheOff() || mergedOnly ? null : await ctxFor(p._h, where, via, repo)
        if (ctx) {
          ctxByHost.set(sh, ctx)
          track.ctxByHost.set(sh, ctx)
        }
        if (!mergedOnly) {
          let who = ctx?.who || null
          if (!who && cacheOff() && (via === 'git' || (!p._holdErr && !(budget.holdUntil(sh, 'host') > now())))) {
            who = await whoFor(p._h, via, repo).catch(() => null)
          }
          p.account = who ? accountIdFor(ctx?.exec || exec, ctx?.host || sh, who) : null
        }
        if (p.provider === 'bitbucket' && ctx && !_composeOnly) {
          const bk = `${ctx.exec}|${ctx.host}`
          bbBefore.set(bk, bbReqCount.get(bk) || 0)
        }
        if (ctx && hostBlocked(ctx)) {
          const blk = blockedLogins.get(loginPrefix(ctx))
          if (_composeOnly || (!fresh && blk && now() - blk.at < inboxInterval(ctx))) {
            track.failedHosts.add(sh)
            errors.push(`${p.host}: ${blk.message}`)
            return
          }
        }
        if (p._holdErr && !ctx) {
          track.failedHosts.add(sh)
          if (mergedOnly && budget.isBackground()) {
            refusedHosts.push(sh)
            return
          }
          errors.push(`${p.host}: ${p._holdErr.message}`)
          return
        }
        if (!_composeOnly) track.hostOrder.set(sh, ++observeSeq)
        const opt = { page: Math.max(1, Math.min(50, +page || 1)), mergedOnly: !!mergedOnly, merged: !!merged, others, ctx, force: !!fresh, track, composeOnly: _composeOnly, fromPoll: _fromPoll, afterActionSeq: _afterActionSeq, startClearGen }
        return ({ github: githubInbox, bitbucket: bitbucketInbox }[p.provider] || gitlabInbox)(p._h, where, via, opt).then(
          (list) => {
            if (cacheClearGen !== startClearGen) return
            if (ctx && hostBlocked(ctx)) {
              const blk = blockedLogins.get(loginPrefix(ctx))
              track.failedHosts.add(sh)
              errors.push(`${p.host}: ${blk?.message || 'Sign-in error (HTTP 401)'}`)
              return
            }
            if (!_composeOnly && !ctx && !track.failedHosts.has(sh)) {
              track.directRefreshedHosts.add(sh)
            }
            items.push(...list)
            moreMerged ||= !!list.more
            if (list.refused) refusedHosts.push(sh)
            if (list.mergedTotal != null) mergedTotal = (mergedTotal || 0) + list.mergedTotal
            for (const w of list.warnings || []) errors.push(`${p.host}: ${w}`)
          },
          (e) => {
            if (e?.cacheCleared || cacheClearGen !== startClearGen) return
            track.failedHosts.add(sh)
            if (e?.cliAccountSwitched) return
            if (mergedOnly && budget.isBackground() && (e instanceof HoldError || e instanceof BudgetError)) {
              refusedHosts.push(sh)
              return
            }
            // Bitbucket: the saved login cannot read pull requests: not signed in for this, so the
            // page shows how to replace the login instead of an error
            if (p.provider === 'bitbucket' && e.data?.kind === 'git-login-denied') {
              p.account = null
              return Object.assign(p, { signedIn: false, via: null, problem: e.message })
            }
            errors.push(`${p.host}: ${e.message}`)
          }
        )
      })
  )
  providers.forEach((p) => {
    delete p._h
    delete p._holdErr
  })
  if (cacheClearGen !== startClearGen) throw clearedError()
  items.sort((a, b) => b.updated - a.updated)

  const cachedHosts = new Set()
  for (const [, hm] of track.hostMeta) {
    if (hm.fromCache) cachedHosts.add(hm.host)
  }
  const uncachedItems = _composeOnly ? [] : items.filter((it) => !cachedHosts.has(serviceHost(it.host)))
  const cachedItems = _composeOnly ? items : items.filter((it) => cachedHosts.has(serviceHost(it.host)))

  // Apply known extras synchronously for cached hosts; never await per-item requests for cached compositions.
  applyStoredExtras(cachedItems, ctxByHost)
  if (uncachedItems.length) {
    await fetchExtrasForItems(uncachedItems, ctxByHost, { notifyOnChange: _notifyOnExtrasChange, startClearGen })
    if (cacheClearGen !== startClearGen) throw clearedError()
  }
  // Record Bitbucket request count for any synchronous (cold/forced) Bitbucket refresh
  for (const [bk, before] of bbBefore) {
    const sent = (bbReqCount.get(bk) || 0) - before
    if (sent > 0) bbLastPerCycle.set(bk, sent)
  }
  // When a cached host started a background refresh, refresh its per-item extras once those lists finish.
  if (!_composeOnly) {
    for (const [loginKey, hm] of track.hostMeta) {
      if (!hm.refreshes.length) continue
      if (hm.staleKeys.length) {
        const staleKeys = hm.staleKeys
        const staleP = Promise.allSettled(hm.refreshes).then(() => {
          if (stopped || cacheClearGen !== startClearGen || !cache || (hm.ctx && hostBlocked(hm.ctx))) return
          if (
            !staleKeys.some(([, , cs]) => cs?.posted) &&
            staleKeys.some(([k, servedAt]) => {
              const e = cache.get(k)
              return e && !e.failed && e.at > servedAt
            })
          ) {
            inboxChanged(hm.ctx)
          }
        })
        track.extrasRefreshes.push(staleP)
      }
      if (!hm.fromCache) continue
      const existing = extrasRefreshInFlight.get(loginKey)
      if (existing) {
        track.extrasRefreshes.push(existing)
        continue
      }
      const hObj = hosts.find((x) => serviceHost(x.host) === hm.host) || _fallbackHost || null
      const bk = hm.ctx?.kind === 'bitbucket' ? `${hm.ctx.exec}|${hm.ctx.host}` : null
      const bgBefore = bk ? bbBefore.get(bk) ?? (bbReqCount.get(bk) || 0) : 0
      const ep = Promise.allSettled(hm.refreshes)
        .then(async () => {
          if (stopped || cacheClearGen !== startClearGen || (hm.ctx && hostBlocked(hm.ctx)) || budget.holdUntil(hm.host) > now()) return
          const listKeys = hm.keys.filter((k) => !k.endsWith(',"user"]'))
          if (listKeys.length && listKeys.every((k) => cache?.get(k)?.failed)) return
          const recomposeTrack = makeTracker()
          const refreshed = await reviewsListUncached(orca, repo, {
            page,
            mergedOnly,
            merged,
            fresh: false,
            _track: recomposeTrack,
            _composeOnly: true,
            _onlyHost: hm.host,
            _fallbackHost: hObj
          }).catch(() => null)
          if (stopped || cacheClearGen !== startClearGen || !refreshed) return
          const rc = recomposeTrack.ctxByHost.get(hm.host) || null
          if (!rc || !hm.ctx || rc.exec !== hm.ctx.exec || rc.host !== hm.ctx.host || rc.via !== hm.ctx.via || rc.who !== hm.ctx.who) return
          await budget.background(() => fetchExtrasForItems(refreshed.items, new Map([[hm.host, hm.ctx]]), { notifyOnChange: true, startClearGen }))
        })
        .catch(() => {})
        .finally(() => {
          if (bk) {
            const sent = (bbReqCount.get(bk) || 0) - bgBefore
            if (sent > 0) bbLastPerCycle.set(bk, sent)
          }
          extrasRefreshInFlight.delete(loginKey)
        })
      extrasRefreshInFlight.set(loginKey, ep)
      track.extrasRefreshes.push(ep)
    }
  }

  // the ones merged here (the queue) whose pipeline still runs after the merge: watched until it is
  // done, whoever's they are, so a merged row stays in Open, marked, instead of leaving and coming back
  if (!mergedOnly && !_composeOnly) {
    const seen = new Set(items.map((i) => i.url))
    const watch = [...mergeJobs.values()].filter((j) => j.state === 'merged' && !seen.has(j.it.url) && now() - j.at < 2 * 3600_000).slice(0, 10)
    if (watch.length) {
      await pool(watch, 4, async (j) => {
        const ciRes = await onHost(j.host, () => reviewCi(j.it, undefined, startClearGen)).catch(() => null) // where it was merged
        const ci = ciRes?.ci ?? null
        if (ci === 'running' || ci === 'pending') items.push({ ...j.it, roles: j.it.roles?.length ? j.it.roles : ['repo'], state: 'merged', recent: true, watched: true, mergedAt: j.at / 1000, ci })
      })
    }
  }
  // grouped like Orca's sidebar: the Project Group of the repository each one belongs to
  const byRepo = new Map(others.map((o) => [`${o.host}|${String(o.path).toLowerCase()}`, o]))
  for (const it of items) {
    const o = byRepo.get(`${it.host}|${String(it.repo).toLowerCase()}`)
    if (o) Object.assign(it, { inOrca: true, group: o.group || null })
  }
  // Re-check blocked logins and CLI account switches after item details and watched jobs (P14, R18).
  for (const [sh, ctx] of ctxByHost) {
    if (ctx && hostBlocked(ctx)) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (serviceHost(items[i].host) === sh) items.splice(i, 1)
      }
      track.failedHosts.add(sh)
      const blk = blockedLogins.get(loginPrefix(ctx))
      const msg = blk?.message || 'Sign-in error (HTTP 401)'
      if (!errors.some((e) => e.includes(sh) && e.includes('401'))) {
        errors.push(`${ctx.host}: ${msg}`)
      }
    } else if (!_composeOnly && ctx?.via === 'cli' && !(await cliIdentityStillMatches(ctx))) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (serviceHost(items[i].host) === sh) items.splice(i, 1)
      }
      for (const p of providers) if (serviceHost(p.host) === sh) p.account = null
      track.failedHosts.add(sh)
    }
  }
  if (cacheClearGen !== startClearGen) throw clearedError()
  const cacheInfo = {
    at: track.oldestAt === Infinity ? now() : track.oldestAt,
    interval: track.maxInterval,
    failed: track.anyFailed,
    fromCache: _composeOnly ? track.cachedListCount > 0 : track.listCount > 0 && track.allFromCache
  }
  const hostSet = new Set(providers.map((p) => serviceHost(p.host)))
  const holds = budget.holds().filter((x) => hostSet.has(x.host))
  return {
    items,
    providers,
    errors,
    moreMerged,
    mergedTotal,
    repoPath: where?.path || null,
    repoHost: where?.host || null,
    cache: cacheInfo,
    holds,
    ...(refusedHosts.length ? { refusedHosts: [...new Set(refusedHosts)] } : {})
  }
}

/** A review item as an API target, and how to reach it (gh/glab or the saved Git login). */
async function itemTarget(it, ctx) {
  const host = String(it.host || (it.provider === 'github' ? 'github.com' : ''))
  if (!/^[\w.-]+(:\d+)?$/.test(host)) throw new GitError('bad host')
  const w = { kind: FORGES.includes(it.provider) ? it.provider : 'gitlab', host, hostname: host.replace(/:\d+$/, ''), protocol: it.protocol === 'http' ? 'http' : 'https', path: '' }
  if (w.kind === 'bitbucket') {
    const m = String(it.url).match(/^https?:\/\/([^/]+)\/([\w.-]+\/[\w.-]+)\/pull-requests\/(\d+)\/?$/)
    if (!m || m[1].toLowerCase() !== host.toLowerCase()) throw new GitError('not a Bitbucket pull request link')
    w.path = m[2]
    w.number = +m[3]
  } else if (w.kind === 'github') {
    const m = String(it.url).match(/^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)$/)
    if (!m || m[1].toLowerCase() !== host.toLowerCase()) throw new GitError('not a GitHub pull request link')
    w.path = m[2]
    w.number = +m[3]
  } else {
    if (!Number.isInteger(+it.projectId) || !Number.isInteger(+it.number)) throw new GitError('bad merge request')
    w.mr = `projects/${+it.projectId}/merge_requests/${+it.number}`
  }
  let via
  if (ctx) {
    if (ctx.via === 'cli') via = (await cliSignedIn(w.kind, w.host)) ? 'cli' : null
    else if (ctx.via === 'git') via = (await hasGitLogin(w)) ? 'git' : null
    else via = null
  } else {
    via = await viaFor(w, undefined, it.via === 'git' ? 'git' : undefined)
  }
  if (!via) throw new GitError(w.kind === 'bitbucket' ? `There is no saved Git login for ${host}: save your Bitbucket user name and an API token in Git` : `Neither ${cliFor(w.kind)} nor a saved Git login can reach ${host}`)
  return { w, via }
}
const cliFail = (r, what) => new GitError((r.stderr || r.stdout).trim() || what)

/** My approval and the approval count of one pull/merge request, for the list. */
async function reviewApprovals(it, ctx, startClearGen) {
  // Bitbucket: its list already said (from the participants)
  if (it.provider === 'bitbucket') return it.approvedCount == null ? null : { myApproved: !!it.myApproved, approvedCount: it.approvedCount, approvalsRequired: null }
  const { w, via } = await itemTarget(it, ctx)
  if (w.kind === 'github') {
    const list = await forgeCall(w, via, 'GET', `/repos/${w.path}/pulls/${w.number}/reviews?per_page=100`, undefined, undefined, ctx, ctx ? `github:reviews:${w.path}#${w.number}` : undefined, undefined, startClearGen)
    const latest = new Map()
    for (const r of Array.isArray(list) ? list : []) if (r.user?.login && r.state !== 'COMMENTED' && r.state !== 'PENDING') latest.set(r.user.login, r.state)
    return { myApproved: !!it.me && latest.get(it.me) === 'APPROVED', approvedCount: [...latest.values()].filter((s) => s === 'APPROVED').length, approvalsRequired: null }
  }
  const a = await gitlabGet(w, via, `${w.mr}/approvals`, { ctx, startClearGen })
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new GitError(`${w.host} answered without approvals`)
  const by = (a.approved_by || []).map((x) => x.user?.username).filter(Boolean)
  return { myApproved: a.user_has_approved ?? (!!it.me && by.includes(it.me)), approvedCount: by.length, approvalsRequired: a.approvals_required ?? null }
}

/** Approve, request changes or comment on a pull/merge request. */
async function reviewAct(it, { _skipRefresh = false } = {}) {
  const { action } = it
  const text = String(it.body || '').trim()
  if (!['approve', 'unapprove', 'merge', 'changes', 'comment'].includes(action)) throw new GitError('unknown review action')
  if ((action === 'changes' || action === 'comment') && !text) throw new GitError('Write a comment first')
  const { w, via } = await itemTarget(it)
  const finish = (res) => {
    if (!_skipRefresh && !cacheOff()) scheduleRefreshHost(w, it, via)
    return res
  }
  if (action === 'merge') return finish(await reviewMerge(w, via, it))
  if (w.kind === 'bitbucket') return finish(await bitbucketAct(w, action, text))
  if (action === 'unapprove') {
    if (w.kind === 'github') throw new GitError('GitHub does not let you take back an approval: request changes or comment instead')
    await forgeCall(w, via, 'POST', `/${w.mr}/unapprove`)
    return finish({ ok: true })
  }
  if (w.kind === 'github') {
    if (via === 'cli') {
      const flag = { approve: '--approve', changes: '--request-changes', comment: '--comment' }[action]
      const r = await forgeCli(w.host, 'gh', ['pr', 'review', it.url, flag, ...(text ? ['--body', text] : [])], { timeout: 60_000 })
      if (r.code !== 0) throw cliFail(r, 'gh could not submit the review')
    } else {
      const event = { approve: 'APPROVE', changes: 'REQUEST_CHANGES', comment: 'COMMENT' }[action]
      await forgeApi(w, 'POST', `/repos/${w.path}/pulls/${w.number}/reviews`, { body: { event, ...(text ? { body: text } : {}) } })
    }
    return finish({ ok: true })
  }
  const post = async (p, fields = {}) => {
    if (via === 'git') return forgeApi(w, 'POST', `/${p}`, { body: fields })
    const r = await forgeCli(w.host, 'glab', ['api', '--hostname', w.host, '-X', 'POST', ...Object.entries(fields).flatMap(([k, v]) => ['-f', `${k}=${v}`]), p], { timeout: 60_000 })
    if (r.code !== 0) throw Object.assign(cliFail(r, `could not post to ${p}`), { status: /404|not found/i.test(r.stderr + r.stdout) ? 404 : undefined })
    return jsonOf(r)
  }
  if (text) await post(`${w.mr}/notes`, { body: action === 'changes' ? `**Changes requested**\n\n${text}` : text })
  if (action === 'approve') await post(`${w.mr}/approve`)
  else if (action === 'changes') {
    // take back an earlier approval; "not approved yet" (404) is fine
    await post(`${w.mr}/unapprove`).catch((e) => {
      if (e.status !== 404) throw e
    })
  }
  return finish({ ok: true })
}

/**
 * Merge a pull/merge request. GitLab: squash, delete the source branch, or auto-merge once the
 * pipeline passes. GitHub: merge or squash, then delete the head branch when asked.
 */
async function reviewMerge(w, via, it, wait = (fn) => fn()) {
  const o = it.options || {}
  if (w.kind === 'bitbucket') return bitbucketMerge(w, it, wait)
  if (w.kind === 'github') {
    const pr = await wait(() => forgeCall(w, via, 'GET', `/repos/${w.path}/pulls/${w.number}`))
    const r = await wait(() => forgeCall(w, via, 'PUT', `/repos/${w.path}/pulls/${w.number}/merge`, { merge_method: o.squash ? 'squash' : 'merge', sha: pr?.head?.sha }))
    if (r && r.merged === false) throw new GitError(r.message || 'GitHub did not merge it')
    if (o.removeSource && pr?.head?.ref && pr.head.repo?.full_name === pr.base?.repo?.full_name)
      await forgeCall(w, via, 'DELETE', `/repos/${w.path}/git/refs/heads/${pr.head.ref.split('/').map(encodeURIComponent).join('/')}`).catch(() => null)
    return { ok: true, state: 'merged' }
  }
  const softWait = (fn, opts) =>
    wait(fn, opts).catch((e) => {
      if (e?.queueDeadline || stopped) throw e
      return null
    })
  const body = { squash: !!o.squash, should_remove_source_branch: !!o.removeSource }
  if (o.auto) body.merge_when_pipeline_succeeds = true
  let before = await softWait(() => forgeCall(w, via, 'GET', `/${w.mr}`))
  // The merge request keeps its own "delete source branch" and "squash" (set when it was opened), and
  // GitLab follows those over the merge call's, above all when it merges later, once the pipeline
  // passes: make them say what was chosen here first.
  const fix = {}
  if (before && o.removeSource !== undefined && !!before.force_remove_source_branch !== !!o.removeSource) fix.remove_source_branch = !!o.removeSource
  if (before && o.squash !== undefined && !!before.squash !== !!o.squash) fix.squash = !!o.squash
  if (Object.keys(fix).length) before = (await softWait(() => forgeCall(w, via, 'PUT', `/${w.mr}`, fix))) || before
  if (!o.auto && (before?.has_conflicts || before?.detailed_merge_status === 'conflict' || before?.detailed_merge_status === 'broken_status'))
    throw new GitError('It has merge conflicts: resolve them first (on GitLab, or merge the target branch into it and push)')
  let r = await wait(() => forgeCall(w, via, 'PUT', `/${w.mr}/merge`, body))
  // GitLab can answer before the merge is done, or not merge at all: only "merged" counts
  if (!o.auto && r?.state !== 'merged') {
    await sleep(process.env.GITX_QUEUE_POLL ? Math.min(1500, +process.env.GITX_QUEUE_POLL) : 1500)
    r = (await softWait(() => forgeCall(w, via, 'GET', `/${w.mr}`), { bounded: false })) || r
    if (r?.state !== 'merged') throw new GitError(`GitLab did not merge it${r?.merge_error ? `: ${r.merge_error}` : r?.detailed_merge_status ? ` (${String(r.detailed_merge_status).replace(/_/g, ' ')})` : ''}`)
  }
  // "Delete source branch" was asked for and the branch is still there after the merge: delete it
  const src = before?.source_branch
  const project = w.mr.split('/merge_requests/')[0]
  if (o.removeSource && !o.auto && r?.state === 'merged' && src && before?.source_project_id === before?.target_project_id) {
    const path = `/${project}/repository/branches/${encodeURIComponent(src)}`
    if (await forgeCall(w, via, 'GET', path).then(Boolean, () => false)) await forgeCall(w, via, 'DELETE', path).catch(() => null)
  }
  return { ok: true, state: r?.state === 'merged' ? 'merged' : 'auto' }
}

/**
 * Merge queue: "Approve & merge" on several runs here, in the background, so it goes on when the tab
 * closes. Merge requests of one project go one at a time (each merge changes the target branch, so the
 * next one has to be checked or rebased again); different projects run side by side.
 */
const mergeJobs = new Map() // url -> job
const mergeLanes = new Set() // projects with a runner going
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const laneOf = (it) => `${it.provider}|${it.host || ''}|${it.repo}`
const jobView = (j) => ({ url: j.it.url, repo: j.it.repo, number: j.it.number, title: j.it.title, state: j.state, note: j.note, error: j.error || null, position: j.position ?? null, at: j.at })

function queueMerges(items, { approve = true } = {}) {
  for (const it of items) {
    const cur = mergeJobs.get(it.url)
    if (cur && !['merged', 'failed'].includes(cur.state)) continue // already queued
    // the options chosen when it was queued (delete source branch, squash); none: the MR's own
    const options = it.options && typeof it.options === 'object' ? { squash: it.options.squash === undefined ? undefined : !!it.options.squash, removeSource: it.options.removeSource === undefined ? undefined : !!it.options.removeSource } : null
    const clean = { ...it, ci: undefined, action: undefined, options: undefined, locator: undefined }
    // the machine of this request: its job runs there even when it joins a queue another machine started
    mergeJobs.set(it.url, { it: clean, host: currentHost(), options, approve: approve && !!it.wantApprove, state: 'queued', note: 'Waiting for its turn', at: Date.now() })
  }
  for (const lane of new Set(items.map(laneOf))) if (!mergeLanes.has(lane)) runLane(lane)
  return mergeQueueState()
}

function mergeQueueState() {
  // finished ones are shown for a while, then dropped
  // failed ones go after 15 minutes; merged ones are kept 2 hours (their pipeline is watched meanwhile)
  for (const [url, j] of mergeJobs) if ((j.state === 'failed' && Date.now() - j.at > 15 * 60_000) || (j.state === 'merged' && Date.now() - j.at > 2 * 3600_000)) mergeJobs.delete(url)
  const lanes = new Map()
  for (const j of mergeJobs.values())
    if (j.state === 'queued') {
      const n = (lanes.get(laneOf(j.it)) || 0) + 1
      lanes.set(laneOf(j.it), n)
      j.position = n
    } else j.position = null
  return { jobs: [...mergeJobs.values()].map(jobView) }
}

async function runLane(lane) {
  mergeLanes.add(lane)
  try {
    for (;;) {
      const job = [...mergeJobs.values()].find((j) => j.state === 'queued' && laneOf(j.it) === lane)
      if (!job) break
      try {
        await onHost(job.host, () => runMergeJob(job))
      } catch (e) {
        Object.assign(job, { state: 'failed', note: 'Not merged', error: e?.message || String(e), at: Date.now() })
      }
      const ref = `${job.it.repo} ${job.it.provider === 'gitlab' ? '!' : '#'}${job.it.number}`
      if (ORCA?.host?.has?.('notifications.show'))
        await ORCA.host.call('notifications.show', job.state === 'merged' ? { title: 'Merged', body: `${ref}: ${job.it.title}` } : job.state === 'auto' ? { title: 'Will merge when the pipeline passes', body: `${ref}: ${job.it.title}` } : { title: 'Could not merge', body: `${ref}: ${job.error}` }).catch(() => {})
    }
  } finally {
    mergeLanes.delete(lane)
  }
}

async function runMergeJob(job) {
  const set = (state, note) => Object.assign(job, { state, note, at: Date.now() })
  const it = job.it
  const deadline = now() + 60 * 60_000
  const checkExpired = () => {
    if (now() >= deadline) throw Object.assign(new GitError('Waited an hour and it still cannot be merged'), { queueDeadline: true })
  }
  const holdTimeout = (host, until) => {
    const h = host || it.host || 'Service'
    const msg =
      until && now() < deadline
        ? `${h} asked to wait until ${new Date(until).toLocaleTimeString()}, which is past this job's hour`
        : `${h} kept asking to wait`
    return Object.assign(new GitError(msg), { queueDeadline: true })
  }
  let targetHost = null
  let targetVia = null
  let refreshedAtEnd = false
  // Merge queue jobs are started by the person, never inside budget.background(), so BudgetError cannot reach here.
  const waitUntil = (until) =>
    new Promise((resolve) => {
      let id = null
      const finish = () => {
        untrackTimer(id)
        stopHooks.delete(finish)
        resolve()
      }
      stopHooks.add(finish)
      const tick = () => {
        if (stopped || now() >= until) return finish()
        const rem = until - now()
        const step = process.env.GITX_QUEUE_POLL ? Math.min(rem, Math.max(10, +process.env.GITX_QUEUE_POLL)) : Math.min(rem, 1000)
        id = trackTimeout(tick, Math.max(1, step))
        if (!id) finish()
      }
      tick()
    })
  const waitHold = async (fn, { bounded = true } = {}) => {
    for (;;) {
      try {
        return await (bounded ? mutationDeadlineCtx.run(checkExpired, fn) : fn())
      } catch (e) {
        const until = e instanceof HoldError ? e.until : e?.resetAt && (e.status === 429 || e.status === 403) ? e.resetAt : 0
        if (!until || stopped) throw e
        if (bounded && now() >= deadline) throw holdTimeout(e.host)
        if (bounded && until >= deadline) throw holdTimeout(e.host, until)
        const prev = { state: job.state, note: job.note }
        set('waiting', `${e.host || it.host || 'Service'} asked to wait until ${new Date(until).toLocaleTimeString()}`)
        await waitUntil(bounded ? Math.min(until, deadline) : until)
        if (stopped) throw e
        if (bounded && now() >= deadline) throw holdTimeout(e.host)
        if (prev.state !== 'queued') set(prev.state, prev.note)
      }
    }
  }
  try {
    if (job.approve) {
      await waitHold(async () => {
        set('approving', 'Approving')
        await reviewAct({ ...it, action: 'approve' }, { _skipRefresh: true }).catch((e) => {
          if (e?.queueDeadline || !/already|approved/i.test(e.message)) throw e
        })
      })
      if (!cacheOff()) {
        const t = await itemTarget(it).catch(() => null)
        if (t?.w) {
          targetHost = t.w
          targetVia = t.via
          scheduleRefreshHost(t.w, it, t.via)
        }
      }
    }
    const { w, via } = await waitHold(() => itemTarget(it))
    targetHost = w
    targetVia = via
    let rebased = false
    let autoSet = false
    // GitLab and GitHub need a moment after each change (merge, rebase, approval) to say what is possible
    try {
      while (!stopped && now() < deadline) {
        const d = await waitHold(() => reviewDetail(it))
        if (d.state === 'merged') {
          set('merged', 'Merged')
          refreshedAtEnd = true
          if (!cacheOff()) scheduleRefreshHost(w, it, via)
          return
        }
        if (d.state !== 'open') throw new GitError(`It is ${d.state}`)
        const m = d.merge || {}
        if (m.autoSet) autoSet = true
        if (now() >= deadline) break
        const st = d.mergeable || ''
        if (m.ready) {
          set('merging', 'Merging')
          const r = await reviewMerge(w, via, { ...it, options: { squash: job.options?.squash ?? m.squash, removeSource: job.options?.removeSource ?? m.removeSource } }, waitHold)
          if (r.state === 'merged') {
            set('merged', 'Merged')
            refreshedAtEnd = true
            if (!cacheOff()) scheduleRefreshHost(w, it, via)
            return
          }
        } else if (d.provider === 'bitbucket' && st === 'ci_still_running') {
          set('pipeline', 'Merges when the pipeline passes')
        } else if (['checking', 'unchecked', 'unknown', 'preparing'].includes(st)) {
          set('waiting', 'Waiting for ' + forgeName(d.provider) + ' to check it')
        } else if ((st === 'need_rebase' || st === 'behind') && !rebased) {
          // the target moved on (often: the one merged just before): bring the branch up to date
          await waitHold(() => {
            set('rebasing', d.provider === 'github' ? 'Updating the branch' : 'Rebasing onto the target')
            return w.kind === 'github'
              ? forgeCall(w, via, 'PUT', `/repos/${w.path}/pulls/${w.number}/update-branch`, {})
              : forgeCall(w, via, 'PUT', `/${w.mr}/rebase`, {})
          })
          rebased = true
        } else if (m.canAuto || m.autoSet || (rebased && ['ci_still_running', 'ci_must_pass'].includes(st))) {
          // only the pipeline is in the way: GitLab merges it when it passes; the next one waits for that
          if (!m.autoSet && !autoSet) {
            await reviewMerge(w, via, { ...it, options: { squash: job.options?.squash ?? m.squash, removeSource: job.options?.removeSource ?? m.removeSource, auto: true } }, waitHold).catch((e) => {
              if (e?.queueDeadline || stopped) throw e
              return null
            })
            autoSet = true
          }
          set('pipeline', 'Merges when the pipeline passes')
        } else if (st === 'need_rebase' && rebased) {
          set('rebasing', 'Waiting for the rebase')
        } else throw new GitError(m.reason || 'It cannot be merged')
        if (now() >= deadline) break
        await sleep(+process.env.GITX_QUEUE_POLL || (job.state === 'pipeline' ? 15_000 : 4_000))
      }
    } catch (e) {
      if (e?.queueDeadline && autoSet) return set('auto', 'Merges when the pipeline passes')
      throw e
    }
    // an hour on: it is set to merge by itself, let the next one go
    if (autoSet) return set('auto', 'Merges when the pipeline passes')
    throw new GitError('Waited an hour and it still cannot be merged')
  } finally {
    if (!refreshedAtEnd && !cacheOff() && targetHost) {
      scheduleRefreshHost(targetHost, it, targetVia)
    }
  }
}

/**
 * One pull/merge request in full, for the detail page: description, people and their review state,
 * approvals, comments (with file and line for inline ones) and commits. Same shape for GitHub and GitLab.
 */
async function reviewDetail(it) {
  const { w, via } = await itemTarget(it)
  const t = (s) => (s ? Date.parse(s) / 1000 : 0)
  const soft = (p) => p.catch(() => null)
  if (w.kind === 'bitbucket') return bitbucketDetail(w, it)
  if (w.kind === 'github') {
    const get = (p) => forgeCall(w, via, 'GET', p)
    const base = `/repos/${w.path}`
    const [pr, reviews, issueComments, lineComments, commits, meU] = await Promise.all([
      get(`${base}/pulls/${w.number}`),
      soft(get(`${base}/pulls/${w.number}/reviews?per_page=100`)),
      soft(get(`${base}/issues/${w.number}/comments?per_page=100`)),
      soft(get(`${base}/pulls/${w.number}/comments?per_page=100`)),
      soft(get(`${base}/pulls/${w.number}/commits?per_page=100`)),
      soft(get('/user'))
    ])
    if (!pr) throw new GitError('could not read the pull request')
    const meG = meU?.login || it.me || ''
    // each person's latest review decides their state
    const latest = new Map()
    for (const r of Array.isArray(reviews) ? reviews : []) {
      const who = r.user?.login
      if (!who || r.state === 'COMMENTED' || r.state === 'PENDING') continue
      latest.set(who, r.state === 'APPROVED' ? 'approved' : r.state === 'CHANGES_REQUESTED' ? 'changes' : 'pending')
    }
    const people = new Map((pr.requested_reviewers || []).map((u) => [u.login, 'pending']))
    for (const [who, st] of latest) people.set(who, st)
    const comments = [
      ...(Array.isArray(issueComments) ? issueComments : []).map((c) => ({ author: c.user?.login || '', body: c.body || '', at: t(c.created_at) })),
      ...(Array.isArray(reviews) ? reviews : []).filter((r) => (r.body || '').trim()).map((r) => ({ author: r.user?.login || '', body: r.body, at: t(r.submitted_at), kind: r.state === 'APPROVED' ? 'approved' : r.state === 'CHANGES_REQUESTED' ? 'changes' : null })),
      ...(Array.isArray(lineComments) ? lineComments : []).map((c) => ({ author: c.user?.login || '', body: c.body || '', at: t(c.created_at), file: c.path, line: c.line || c.original_line || null }))
    ].sort((a, b) => a.at - b.at)
    return {
      provider: 'github',
      title: pr.title || '',
      body: pr.body || '',
      state: pr.merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
      draft: !!pr.draft,
      author: pr.user?.login || '',
      created: t(pr.created_at),
      source: pr.head?.ref || '',
      target: pr.base?.ref || '',
      headSha: pr.head?.sha || '',
      url: pr.html_url || it.url,
      labels: (pr.labels || []).map((l) => l.name).filter(Boolean),
      assignees: (pr.assignees || []).map((u) => u.login),
      reviewers: [...people].map(([name, state]) => ({ name, state })),
      approvals: { given: [...latest.values()].filter((s) => s === 'approved').length, required: null },
      stats: { files: pr.changed_files ?? null, add: pr.additions ?? null, del: pr.deletions ?? null },
      mergeable: pr.mergeable_state || null,
      me: meG,
      myApproved: !!meG && latest.get(meG) === 'approved',
      canApprove: !!meG && pr.user?.login !== meG,
      approveBlock: !meG ? 'unknown' : pr.user?.login === meG ? 'own' : null,
      canUnapprove: false,
      merge: ghMergeInfo(pr),
      comments,
      commits: (Array.isArray(commits) ? commits : []).map((c) => ({ sha: c.sha, subject: String(c.commit?.message || '').split('\n')[0], author: c.commit?.author?.name || c.author?.login || '', at: t(c.commit?.author?.date) }))
    }
  }
  const [mr, approvals, notes, commits, meU] = await Promise.all([
    gitlabGet(w, via, w.mr),
    soft(gitlabGet(w, via, `${w.mr}/approvals`)),
    soft(gitlabGet(w, via, `${w.mr}/notes?sort=asc&order_by=created_at&per_page=100`)),
    soft(gitlabGet(w, via, `${w.mr}/commits?per_page=100`)),
    soft(gitlabGet(w, via, 'user'))
  ])
  if (!mr) throw new GitError('could not read the merge request')
  const meL = meU?.username || it.me || ''
  const approvedBy = new Set((approvals?.approved_by || []).map((a) => a.user?.username).filter(Boolean))
  const reviewers = (mr.reviewers || []).map((u) => ({ name: u.username, state: approvedBy.has(u.username) ? 'approved' : 'pending' }))
  for (const u of approvedBy) if (!reviewers.some((r) => r.name === u)) reviewers.push({ name: u, state: 'approved' })
  return {
    provider: 'gitlab',
    title: mr.title || '',
    body: mr.description || '',
    state: mr.state === 'merged' ? 'merged' : mr.state === 'closed' ? 'closed' : 'open',
    draft: !!(mr.draft || mr.work_in_progress),
    author: mr.author?.username || '',
    created: t(mr.created_at),
    source: mr.source_branch || '',
    target: mr.target_branch || '',
    headSha: mr.sha || '',
    url: mr.web_url || it.url,
    labels: (mr.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean),
    assignees: (mr.assignees || []).map((u) => u.username),
    reviewers,
    approvals: { given: approvedBy.size, required: approvals ? (approvals.approvals_required ?? null) : null },
    stats: { files: mr.changes_count != null ? parseInt(mr.changes_count, 10) || null : null, add: null, del: null },
    mergeable: mr.detailed_merge_status || mr.merge_status || null,
    me: meL,
    myApproved: approvals?.user_has_approved ?? (!!meL && approvedBy.has(meL)),
    canApprove: approvals?.user_can_approve ?? (!!meL && mr.author?.username !== meL),
    approveBlock: !!meL && mr.author?.username === meL ? 'own' : null,
    canUnapprove: true,
    merge: glMergeInfo(mr, approvals),
    comments: (Array.isArray(notes) ? notes : [])
      .filter((n) => !n.system)
      .map((n) => ({ author: n.author?.username || '', body: n.body || '', at: t(n.created_at), file: n.position?.new_path || null, line: n.position?.new_line || null })),
    commits: (Array.isArray(commits) ? commits : []).map((c) => ({ sha: c.id, subject: c.title || String(c.message || '').split('\n')[0], author: c.author_name || '', at: t(c.created_at) }))
  }
}

/** Can it be merged now, and if not why (in GitLab's words); the merge options' defaults. */
function glMergeInfo(mr, approvals) {
  const st = mr.detailed_merge_status || ''
  const pipe = mr.head_pipeline?.status || mr.pipeline?.status || null
  const ci = pipe === 'success' ? 'passed' : pipe === 'failed' ? 'failed' : ['running', 'pending', 'created', 'waiting_for_resource', 'preparing', 'scheduled'].includes(pipe) ? 'running' : pipe ? pipe : null
  const why = {
    draft_status: 'Mark it as ready first: it is a draft',
    not_approved: `Needs approval${approvals?.approvals_left ? ` (${approvals.approvals_left} more)` : ''}`,
    conflict: 'Merge conflicts must be resolved first',
    broken_status: 'Merge conflicts must be resolved first',
    need_rebase: 'The source branch must be rebased onto the target first',
    discussions_not_resolved: 'All threads must be resolved first',
    ci_must_pass: 'The pipeline must pass first',
    ci_still_running: 'The pipeline is still running',
    blocked_status: 'Blocked by another merge request',
    not_open: 'It is not open',
    requested_changes: 'A reviewer requested changes',
    jira_association_missing: 'A Jira issue must be linked first',
    checking: 'GitLab is still checking whether it can be merged',
    unchecked: 'GitLab is still checking whether it can be merged'
  }[st]
  const can = mr.user?.can_merge !== false
  const ready = mr.state === 'opened' && (st ? st === 'mergeable' : !mr.has_conflicts && mr.merge_status !== 'cannot_be_merged')
  return {
    ready: ready && can,
    // GitLab merges a running pipeline's MR when it passes: offered when only the pipeline is in the way
    canAuto: can && mr.state === 'opened' && (st === 'ci_still_running' || (ready && ci === 'running')),
    autoSet: !!mr.merge_when_pipeline_succeeds,
    reason: !can ? 'You are not allowed to merge here' : ready ? null : why || (mr.has_conflicts ? 'Merge conflicts must be resolved first' : 'GitLab says it cannot be merged yet'),
    ci,
    squash: !!mr.squash || mr.squash_on_merge === true,
    removeSource: !!(mr.force_remove_source_branch ?? mr.should_remove_source_branch)
  }
}
function ghMergeInfo(pr) {
  const st = pr.mergeable_state || ''
  const why = { dirty: 'Merge conflicts must be resolved first', blocked: 'Blocked: needs approvals or passing checks', behind: 'The branch is out of date with the base branch', draft: 'Mark it as ready first: it is a draft', unknown: 'GitHub is still checking whether it can be merged', unstable: null, clean: null, has_hooks: null }[st]
  const ready = pr.state === 'open' && !pr.merged && pr.mergeable !== false && !pr.draft && !why
  return { ready, canAuto: false, autoSet: !!pr.auto_merge, reason: ready ? null : pr.draft ? 'Mark it as ready first: it is a draft' : why || 'GitHub says it cannot be merged yet', ci: null, squash: false, removeSource: true }
}

/** A pull/merge request's title, description and diff, from its service. */
async function reviewMaterial(it) {
  const { w, via } = await itemTarget(it)
  if (w.kind === 'bitbucket') {
    const base = bbPr(w.path, w.number)
    const [v, diff] = await Promise.all([forgeApi(w, 'GET', base), forgeApi(w, 'GET', `${base}/diff`, { accept: 'text/plain', raw: true })])
    return { title: v?.title || '', body: v?.description || '', source: v?.source?.branch?.name, target: v?.destination?.branch?.name, diff, headSha: v?.source?.commit?.hash }
  }
  if (w.kind === 'github') {
    if (via === 'cli') {
      const [view, diff] = await Promise.all([
        forgeCli(w.host, 'gh', ['pr', 'view', it.url, '--json', 'title,body,baseRefName,headRefName,headRefOid'], { timeout: 60_000 }),
        forgeCli(w.host, 'gh', ['pr', 'diff', it.url], { timeout: 90_000 })
      ])
      if (diff.code !== 0) throw new GitError(diff.stderr.trim() || 'gh could not read the diff')
      const v = jsonOf(view) || {}
      return { title: v.title || '', body: v.body || '', source: v.headRefName, target: v.baseRefName, diff: diff.stdout, headSha: v.headRefOid }
    }
    const p = `/repos/${w.path}/pulls/${w.number}`
    const [v, diff] = await Promise.all([forgeApi(w, 'GET', p), forgeApi(w, 'GET', p, { accept: 'application/vnd.github.diff', raw: true })])
    return { title: v.title || '', body: v.body || '', source: v.head?.ref, target: v.base?.ref, diff, headSha: v.head?.sha }
  }
  const m = await gitlabGet(w, via, `${w.mr}/changes`)
  if (!m) throw new GitError('could not read the merge request')
  const diff = (m.changes || [])
    .map((c) => `diff --git a/${c.old_path} b/${c.new_path}\n--- a/${c.old_path}\n+++ b/${c.new_path}\n${c.diff}`)
    .join('\n')
  return { title: m.title || '', body: m.description || '', source: m.source_branch, target: m.target_branch, diff, diffRefs: m.diff_refs, changes: (m.changes || []).map((c) => ({ old_path: c.old_path, new_path: c.new_path })) }
}

/** Review a pull/merge request with the AI agent: summary, issues with file and line, a verdict. */
/**
 * Resolve one conflicted file with AI: it gets the file with its conflict markers and both sides' names
 * and returns the whole file, merged. Nothing is written here; the panel shows it or saves it.
 */
async function aiResolveFile(repo, file, agent) {
  const a = AI[agent] || AI.claude
  const full = await workPath(repo, file)
  const text = await fsx.read(full, 'utf8')
  if (!/^<<<<<<< /m.test(text)) throw new GitError(`${file} has no conflict markers`)
  if (text.length > 200_000) throw new GitError(`${file} is too large for AI (over 200 KB)`)
  const st = await status(repo, { untracked: 'normal' }).catch(() => null)
  const s = st?.sides || {}
  const prompt = [
    `Resolve the git merge conflicts in the file below (${file}).`,
    `"Current" (between <<<<<<< and =======) is ${s.current || 'HEAD'}; "Incoming" (between ======= and >>>>>>>) is ${s.incoming || 'the other side'}.`,
    'Keep the intent of both sides: combine them when both changes are needed, otherwise keep the one that is clearly right.',
    'Output ONLY the complete resolved file: no conflict markers, no code fences, no explanations.',
    `\n${text}`
  ].join('\n')
  const r = await runProc(a.bin, a.args, { cwd: repo, input: prompt, timeout: 110_000, shell: a.shell })
  if (r.code !== 0) throw new GitError(r.code === -1 ? `${a.name} CLI (${a.bin}) was not found on PATH` : r.stderr.trim().split('\n').slice(-3).join('\n') || `${a.name} failed`)
  let out = r.stdout.replace(/^\s*```[\w-]*\n/, '').replace(/\n```\s*$/, '')
  if (/^(<<<<<<<|>>>>>>>) /m.test(out)) throw new GitError(`${a.name} left conflict markers in ${file}`)
  if (!out.trim() && text.trim()) throw new GitError(`${a.name} returned nothing for ${file}`)
  if (text.endsWith('\n') && !out.endsWith('\n')) out += '\n'
  if (text.includes('\r\n') && !out.includes('\r\n')) out = out.replace(/\n/g, '\r\n')
  return { text: out, agent: a.name }
}

/**
 * Before a commit: what is worth a second look. Secret-looking files or lines being added, big files,
 * and committing straight to a main branch. Reads only what is staged; nothing is changed.
 */
const SECRET_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$)[\w.-]+)?|id_(rsa|dsa|ecdsa|ed25519)|[^/]+\.(pem|p12|pfx|key|keystore|jks)|credentials(\.json)?|secrets?\.(json|ya?ml|toml))$/i
const SECRET_LINE = [
  [/AKIA[0-9A-Z]{16}/, 'an AWS access key'],
  [/-----BEGIN (RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY/, 'a private key'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}/, 'a GitHub token'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, 'a GitLab token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\bsk-(live|proj|ant)?[-_]?[A-Za-z0-9]{24,}/, 'an API secret key'],
  [/\bAIza[0-9A-Za-z_-]{35}/, 'a Google API key']
]
async function commitCheck(repo) {
  const st = await status(repo, { untracked: 'normal' })
  const staged = st.files.filter((f) => f.x && f.x !== '.' && f.x !== '?' && !f.conflict).map((f) => f.path)
  const warnings = []
  for (const f of staged) if (SECRET_FILE.test(f)) warnings.push({ kind: 'secret', file: f, text: `${f} looks like a secrets file` })
  // big files: their size in the index
  const sizes = await Promise.all(staged.slice(0, 400).map((f) => git(repo, ['cat-file', '-s', `:${f}`]).then((s) => [f, +s.trim()], () => [f, 0])))
  for (const [f, s] of sizes) if (s > 5 * 1024 * 1024) warnings.push({ kind: 'big', file: f, text: `${f} is ${(s / 1048576).toFixed(1)} MB (big files make the repository slow for everyone)` })
  // secret-looking lines being added
  const diff = await git(repo, ['diff', '--cached', '--no-color', '-U0', '--diff-filter=AM']).catch(() => '')
  let file = ''
  const seen = new Set()
  for (const l of diff.slice(0, 3_000_000).split('\n')) {
    if (l.startsWith('+++ b/')) file = l.slice(6)
    else if (l.startsWith('+') && !l.startsWith('+++'))
      for (const [re, what] of SECRET_LINE)
        if (re.test(l) && !seen.has(file + what)) {
          seen.add(file + what)
          warnings.push({ kind: 'secret', file, text: `${file} adds what looks like ${what}` })
        }
  }
  // straight to a shared main branch: only when it tracks a branch on a server (not a folder or a solo repo)
  if (st.branch && st.upstream && /^(main|master|production|prod|release)$/.test(st.branch)) {
    const remote = st.upstream.split('/')[0]
    const url = (await git(repo, ['config', '--get', `remote.${remote}.url`]).catch(() => '')).trim()
    if (/^(https?:\/\/|ssh:\/\/|git@)/.test(url)) warnings.push({ kind: 'branch', text: `You are committing straight to ${st.branch}, which others pull from` })
  }
  return { warnings, branch: st.branch }
}

/** AI explains a commit or a pull/merge request in plain words: what changed, why, what to watch. */
async function aiExplain(input, agent) {
  const a = AI[agent] || AI.claude
  let title = ''
  let diff = ''
  if (input.item) {
    const m = await reviewMaterial(input.item)
    title = `${m.title}\n\n${(m.body || '').slice(0, 3000)}`
    diff = m.diff
  } else {
    const repo = req(input.repo, 'repo')
    const hash = req(input.hash, 'hash')
    diff = await git(repo, ['show', '--no-color', '--stat', '--patch', '-U2', '--format=%s%n%n%b', hash])
  }
  if (!diff.trim()) throw new GitError('Nothing to explain')
  const prompt = [
    `Explain this ${input.item ? 'pull/merge request' : 'commit'} to a teammate who has not seen it.`,
    'Write Markdown with exactly these parts, short and concrete:',
    '"## What changed" (3-6 bullets, by area or file), "## Why" (one or two sentences; say when you are guessing),',
    '"## Watch out" (risks, behaviour changes or follow-ups; write "Nothing special." when there are none).',
    String(input.instructions || '').trim() ? `Extra instructions: ${String(input.instructions).trim()}` : '',
    title ? `\nTitle and description:\n${title}` : '',
    `\nDiff:\n${diff.length > 80_000 ? diff.slice(0, 80_000) + '\n… (truncated)' : diff}`
  ].join('\n')
  const r = await runProc(a.bin, a.args, { cwd: os.tmpdir(), input: prompt, timeout: 110_000, shell: a.shell })
  if (r.code !== 0) throw new GitError(r.code === -1 ? `${a.name} CLI (${a.bin}) was not found on PATH` : r.stderr.trim().split('\n').slice(-3).join('\n') || `${a.name} failed`)
  return { text: r.stdout.trim(), agent: a.name }
}

async function aiReview(input, agent) {
  const a = AI[agent] || AI.claude
  const mat = await reviewMaterial(input)
  if (!mat.diff.trim()) throw new GitError('This request has no changes to review')
  const diff = mat.diff.length > 90_000 ? mat.diff.slice(0, 90_000) + '\n… (diff truncated)' : mat.diff
  const prompt = [
    'You are a careful senior engineer reviewing a pull request. Review the diff below.',
    'Write the review as Markdown with exactly these parts:',
    '1. A first line "Verdict: APPROVE", "Verdict: REQUEST CHANGES" or "Verdict: COMMENT".',
    '2. "## Summary": two or three sentences on what the change does and whether it is sound.',
    '3. "## Issues": real problems only (bugs, security, data loss, broken edge cases), each as',
    '   "- `path:line` problem, then the suggested fix". Write "None found." when there are none.',
    '4. "## Suggestions": optional smaller improvements, at most five. Omit the section when there are none.',
    'Be specific and brief. Do not praise. Do not restate the diff. Output only the review.',
    String(input.instructions || '').trim() ? `Extra instructions from the reviewer: ${String(input.instructions).trim()}` : '',
    `\nTitle: ${mat.title}`,
    mat.source ? `Branches: ${mat.source} -> ${mat.target}` : '',
    mat.body.trim() ? `\nDescription:\n${mat.body.trim().slice(0, 4000)}` : '',
    `\nDiff:\n${diff}`
  ].join('\n')
  const r = await runProc(a.bin, a.args, { cwd: os.tmpdir(), input: prompt, timeout: 110_000, shell: a.shell })
  if (r.code !== 0) {
    const why = r.code === -1 ? `${a.name} CLI (${a.bin}) was not found on PATH` : r.stderr.trim().split('\n').slice(-3).join('\n')
    throw new GitError(why || `${a.name} failed`)
  }
  const text = r.stdout.trim().replace(/^```(?:markdown)?\n?|```$/g, '').trim()
  const v = text.match(/^\s*\**verdict:?\**\s*(approve|request changes|comment)/im)?.[1]?.toLowerCase()
  const verdict = v === 'approve' ? 'approve' : v === 'request changes' ? 'changes' : 'comment'
  // the verdict line is for the person; the posted review starts at the summary
  const review = text.replace(/^\s*\**verdict:?\**.*\n+/i, '').trim()
  return { review, verdict, title: mat.title }
}

// ---------- AI: review on this machine, before a merge request exists ----------
// A branch against the branch it would merge into (what the merge request will show), or the staged
// changes before a commit. Nothing leaves the machine but the prompt to the AI CLI.
async function aiReviewLocal(repo, { source, target, staged, instructions } = {}, agent) {
  const a = AI[agent] || AI.claude
  let diff
  let what
  if (staged) {
    diff = await git(repo, ['diff', '--cached', '--no-color', '-U3'])
    what = 'staged changes about to be committed'
    if (!diff.trim()) {
      // nothing staged: "Commit all" commits every change, so review those (new files included)
      const untracked = (await git(repo, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean).slice(0, 200)
      diff = await git(repo, ['diff', 'HEAD', '--no-color', '-U3']).catch(() => git(repo, ['diff', '--no-color', '-U3']))
      for (const f of untracked) diff += await git(repo, ['diff', '--no-index', '--no-color', '-U3', '--', '/dev/null', f], { okCodes: [0, 1] }).catch(() => '')
      what = 'changes about to be committed'
    }
    if (!diff.trim()) throw new GitError('There are no changes to review')
  } else {
    // plain git, no GitHub/GitLab needed: works in any repository, with or without a remote
    const tgt = req(target, 'target branch').replace(/^refs\/heads\//, '')
    const src = source ? req(source, 'branch') : (await headInfo(repo)).branch
    if (!src) throw new GitError('HEAD is detached; pick the branch to review')
    const exists = async (ref) => !!(await git(repo, ['rev-parse', '--verify', '-q', ref], { okCodes: [0, 1] })).trim()
    // the target as the remote has it when there is one (what the merge request compares with)
    const remote = await defaultRemote(repo).catch(() => null)
    const base = remote && (await exists(`refs/remotes/${remote}/${tgt}`)) ? `${remote}/${tgt}` : tgt
    const head = (await exists(`refs/heads/${src}`)) ? src : remote && (await exists(`refs/remotes/${remote}/${src}`)) ? `${remote}/${src}` : src
    if (!(await exists(base))) throw new GitError(`There is no branch ${tgt}`)
    if (!(await exists(head))) throw new GitError(`There is no branch ${src}`)
    // from where the branch split off: exactly what the merge request will show
    diff = await git(repo, ['diff', '--no-color', '-U3', `${base}...${head}`]).catch(() => '')
    if (!diff.trim()) throw new GitError(`${src} has no changes compared with ${tgt}`)
    what = `branch ${src} before it is merged into ${tgt}`
  }
  // a very big diff: say which files were left out instead of cutting silently
  const MAX = 90_000
  const files = diff.split(/^(?=diff --git )/m)
  let kept = ''
  const left = []
  for (const f of files) {
    if (kept.length + f.length <= MAX) kept += f
    else left.push((f.match(/^diff --git a\/(.+?) b\//) || [])[1] || '?')
  }
  const prompt = [
    `You are a careful senior engineer. Review the ${what}, so the author can fix problems before asking teammates to review.`,
    'Write the review as Markdown with exactly these parts:',
    '1. A first line "Verdict: READY", "Verdict: FIX FIRST" or "Verdict: OK WITH NOTES".',
    '2. "## Summary": two or three sentences on what the change does and whether it is sound.',
    '3. "## Must fix": real problems only (bugs, security, data loss, broken edge cases), each as',
    '   "- `path:line` problem, then the fix". Write "None found." when there are none.',
    '4. "## Should fix": smaller problems worth fixing now, same format. Omit when there are none.',
    '5. "## Suggestions": at most five optional improvements. Omit when there are none.',
    'Use the file paths exactly as in the diff and the line numbers of the new file. Be specific and brief. Do not praise. Output only the review.',
    String(instructions || '').trim() ? `Extra instructions: ${String(instructions).trim()}` : '',
    left.length ? `\n(${left.length} more changed files were too big to include: ${left.slice(0, 20).join(', ')})` : '',
    `\nDiff:\n${kept}`
  ].join('\n')
  // tests only: GITX_AI_SCRIPT runs a fake agent (node <script>) instead of the real CLI
  const fake = process.env.GITX_AI_SCRIPT
  const r = await runProc(fake ? process.execPath : a.bin, fake ? [fake] : a.args, { cwd: os.tmpdir(), input: prompt, timeout: 170_000, shell: fake ? false : a.shell })
  if (r.code !== 0) {
    const why = r.code === -1 ? `${a.name} CLI (${a.bin}) was not found on PATH` : r.stderr.trim().split('\n').slice(-3).join('\n')
    throw new GitError(why || `${a.name} failed`)
  }
  const text = r.stdout.trim().replace(/^```(?:markdown)?\n?|```$/g, '').trim()
  const v = text.match(/^\s*\**verdict:?\**\s*(ready|fix first|ok with notes)/im)?.[1]?.toLowerCase()
  const verdict = v === 'ready' ? 'ready' : v === 'fix first' ? 'fix' : 'notes'
  const review = text.replace(/^\s*\**verdict:?\**.*\n+/i, '').trim()
  return { review, verdict, files: files.filter((f) => f.trim()).length, left, agent: a.name }
}

// ---------- AI: merge request title and description ----------
async function aiMrDescription(repo, { target, source, instructions }, agent) {
  const a = AI[agent] || AI.claude
  const info = await mrInfo(repo, req(target, 'target branch'), source)
  const remoteTarget = `${info.remote}/${info.target}`
  const base = (await git(repo, ['rev-parse', '--verify', '-q', `refs/remotes/${remoteTarget}`], { okCodes: [0, 1] })).trim() ? remoteTarget : info.target
  let diff = await git(repo, ['diff', '--no-color', '-U2', `${base}...${info.sourceRef}`]).catch(() => '')
  if (!diff.trim() && !info.commits.length) throw new GitError(`${info.source} has no changes compared with ${info.target}`)
  if (diff.length > 80_000) diff = diff.slice(0, 80_000) + '\n… (diff truncated)'
  const prompt = [
    `Write the title and description for a ${info.kind === 'github' ? 'GitHub pull request' : info.kind === 'bitbucket' ? 'Bitbucket pull request' : 'GitLab merge request'} from ${info.source} into ${info.target}.`,
    'Output format, exactly:',
    'Line 1: the title, under 72 characters, no prefix like "Title:".',
    'Line 2: empty.',
    'Then a Markdown description with "## Summary" (two or three sentences: what and why) and "## Changes" (short bullets).',
    'Add "## Testing" only if the diff shows tests or clear manual steps. No other text, no code fences.',
    String(instructions || '').trim() ? `Extra instructions: ${String(instructions).trim()}` : '',
    info.commits.length ? `\nCommits:\n${info.commits.map((c) => `- ${c}`).join('\n')}` : '',
    `\nDiff:\n${diff}`
  ].join('\n')
  const r = await runProc(a.bin, a.args, { cwd: repo, input: prompt, timeout: 110_000, shell: a.shell })
  if (r.code !== 0) throw new GitError(r.code === -1 ? `${a.name} CLI (${a.bin}) was not found on PATH` : r.stderr.trim().split('\n').slice(-3).join('\n') || `${a.name} failed`)
  const out = r.stdout.trim().replace(/^```(?:markdown)?\n?|```$/g, '').trim()
  const [first, ...rest] = out.split(/\r?\n/)
  return { title: first.replace(/^(title:\s*|#+\s*)/i, '').trim(), body: rest.join('\n').trim() }
}

// ---------- CI / pipeline status ----------
const CI_STATE = (s) => {
  s = String(s || '').toLowerCase()
  if (['failure', 'failed', 'error', 'timed_out', 'action_required', 'startup_failure'].includes(s)) return 'failed'
  if (['success', 'successful', 'passed', 'neutral', 'skipped', 'completed'].includes(s)) return 'passed'
  if (['canceled', 'cancelled', 'stopped'].includes(s)) return 'canceled' // stopped: Bitbucket
  if (s) return 'running'
  return null
}
function rollup(states) {
  const list = states.map(CI_STATE).filter(Boolean)
  if (!list.length) return null
  if (list.includes('failed')) return 'failed'
  if (list.includes('running')) return 'running'
  if (list.every((x) => x === 'canceled')) return 'canceled'
  return 'passed'
}
const parseFinishMs = (v) => {
  if (!v) return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? ms : null
}
const maxFinishMs = (vals) => {
  let best = null
  for (const v of vals) {
    const ms = parseFinishMs(v)
    if (ms != null && (best == null || ms > best)) best = ms
  }
  return best
}
const isFinishedCi = (ci) => ci != null && ci !== 'running' && ci !== 'pending'

/** GitHub check runs + commit statuses of one commit, returning { ci, ciFinishedAt } or undefined when the outcome is not known. */
async function githubCommitCiDetail(w, via, sha, cwd, ctx, startClearGen) {
  if (startClearGen !== undefined && cacheClearGen !== startClearGen) throw clearedError()
  const base = `repos/${w.path}/commits/${sha}`
  if (via === 'cli') {
    const [runs, st] = await Promise.all([
      forgeCli(w.host, 'gh', ['api', '--hostname', w.host, `${base}/check-runs`, '--jq', '[.check_runs[] | (.conclusion // .status)]'], { timeout: 30_000, ctx }),
      forgeCli(w.host, 'gh', ['api', '--hostname', w.host, `${base}/status`, '--jq', '[.statuses[].state]'], { timeout: 30_000, ctx })
    ])
    const cliHalf = (r) => {
      if (r.code === 0) {
        const list = jsonOf(r)
        return Array.isArray(list) ? { status: 'ok', list } : { status: 'failed', list: [] }
      }
      const text = `${r.stderr || ''}\n${r.stdout || ''}`
      const denied = (CLI_HTTP_403.test(text) || CLI_HTTP_404.test(text)) && !RATE_LIMIT.test(text) && !classifyCli({ kind: 'github', text })
      return { status: denied ? 'denied' : 'failed', list: [] }
    }
    const rHalf = cliHalf(runs)
    const sHalf = cliHalf(st)
    if (rHalf.status !== 'ok' && sHalf.status !== 'ok') return undefined
    const ci = rollup([...rHalf.list, ...sHalf.list])
    if ((rHalf.status === 'failed' || sHalf.status === 'failed') && ci !== 'failed') return undefined
    return { ci, ciFinishedAt: null }
  }
  const isPermRefusal = (e) => Boolean(e && !isLimitError(e) && (e.status === 403 || e.status === 404))
  const readHalf = (p, field) =>
    p.then(
      (v) => (v && Array.isArray(v[field]) ? { status: 'ok', list: v[field] } : { status: 'failed', list: [] }),
      (e) => ({ status: isPermRefusal(e) ? 'denied' : 'failed', list: [] })
    )
  const [rHalf, sHalf] = await Promise.all([
    readHalf(forgeApi(w, 'GET', `/${base}/check-runs`, { cwd, ctx, startClearGen, ...(ctx ? { etagKey: `github:check-runs:${w.path}@${sha}` } : {}) }), 'check_runs'),
    readHalf(forgeApi(w, 'GET', `/${base}/status`, { cwd, ctx, startClearGen }), 'statuses')
  ])
  if (rHalf.status !== 'ok' && sHalf.status !== 'ok') return undefined
  const checkRuns = rHalf.list
  const statuses = sHalf.list
  const ci = rollup([...checkRuns.map((c) => c.conclusion || c.status), ...statuses.map((s) => s.state)])
  if ((rHalf.status === 'failed' || sHalf.status === 'failed') && ci !== 'failed') return undefined
  const ciFinishedAt = isFinishedCi(ci) ? maxFinishMs([...checkRuns.map((c) => c.completed_at), ...statuses.map((s) => s.updated_at)]) : null
  return { ci, ciFinishedAt }
}
/** GitHub check runs + commit statuses of one commit, through gh or the saved Git login; null when neither answers. */
async function githubCommitCi(w, via, sha, cwd) {
  const r = await githubCommitCiDetail(w, via, sha, cwd)
  return r === undefined ? undefined : r.ci
}
async function ciStatus(repo, { ref = 'HEAD' } = {}) {
  const sha = (await git(repo, ['rev-parse', '--verify', '-q', req(ref, 'ref')], { okCodes: [0, 1] })).trim()
  if (!sha) return { state: null }
  const where = await repoWhere(repo)
  if (!where) return { state: null }
  return memo(`ci|${where.host}|${where.path}|${sha}`, 45_000, async () => {
    const via = await viaFor(where, repo)
    if (!via) return { state: null, reason: cliFor(where.kind) || 'git' }
    if (where.kind === 'bitbucket') {
      const state = await bitbucketCommitCi(where, sha, repo)
      if (state === undefined) return { state: null, reason: 'git' }
      return { state, sha, url: `${where.web}/commits/${sha}` }
    }
    if (where.kind === 'github') {
      const state = await githubCommitCi(where, via, sha, repo)
      if (state === undefined) return { state: null, reason: via === 'cli' ? 'gh' : 'git' }
      return { state, sha, url: `${where.web}/commit/${sha}/checks` }
    }
    const c = await gitlabGet(where, via, `projects/${projectPath(where.path)}/repository/commits/${sha}`).catch(() => null)
    if (!c) return { state: null, reason: via === 'cli' ? 'glab' : 'git' }
    return { state: CI_STATE(c.last_pipeline?.status), sha, url: c.last_pipeline?.web_url || `${where.web}/-/commit/${sha}` }
  })
}
/** CI state and finish time of one review item (pull/merge request head). */
async function reviewCi(it, ctx, startClearGen) {
  if (startClearGen !== undefined && cacheClearGen !== startClearGen) throw clearedError()
  const { w, via } = await itemTarget(it, ctx)
  if (startClearGen !== undefined && cacheClearGen !== startClearGen) throw clearedError()
  if (w.kind === 'bitbucket') {
    const r = await forgeApi(w, 'GET', `${bbPr(w.path, w.number)}/statuses?pagelen=100`, { ctx, startClearGen })
    if (!r || !Array.isArray(r.values)) throw new GitError(`${w.host} answered without statuses`)
    const vals = r.values
    const ci = rollup(vals.map((s) => s.state))
    const ciFinishedAt = isFinishedCi(ci) ? maxFinishMs(vals.map((s) => s.updated_on)) : null
    return { ci, ciFinishedAt }
  }
  if (w.kind === 'github') {
    if (via === 'cli') {
      const r = await forgeCli(w.host, 'gh', ['pr', 'view', it.url, '--json', 'statusCheckRollup', '--jq', '[.statusCheckRollup[] | (.conclusion // .state // .status)]'], { timeout: 30_000, ctx })
      if (r.code !== 0) throw new GitError((r.stderr || r.stdout).trim() || 'gh pr view failed')
      const list = jsonOf(r) || []
      const states = list.map((x) => (typeof x === 'string' ? x : x?.conclusion || x?.state || x?.status))
      const ci = rollup(states)
      const ciFinishedAt = isFinishedCi(ci) ? maxFinishMs(list.map((x) => (typeof x === 'object' ? x?.completedAt || x?.updatedAt : null))) : null
      return { ci, ciFinishedAt }
    }
    const pr = await forgeApi(w, 'GET', `/repos/${w.path}/pulls/${w.number}`, { ctx, startClearGen, ...(ctx ? { etagKey: `github:pull:${w.path}#${w.number}` } : {}) })
    if (!pr?.head?.sha) throw new GitError(`${w.host} answered without pull request head`)
    const res = await githubCommitCiDetail(w, via, pr.head.sha, undefined, ctx, startClearGen)
    if (!res) throw new GitError(`${w.host} answered without commit checks`)
    return res
  }
  const mr = await gitlabGet(w, via, w.mr, { ctx, startClearGen })
  if (!mr || typeof mr !== 'object' || Array.isArray(mr)) throw new GitError(`${w.host} answered without merge request`)
  const ci = CI_STATE(mr?.head_pipeline?.status)
  const ciFinishedAt = isFinishedCi(ci) ? parseFinishMs(mr?.head_pipeline?.finished_at) : null
  return { ci, ciFinishedAt }
}

// ---------- line comments on a pull/merge request ----------
async function reviewLineComment(it, { path: file, line, side, body }) {
  const text = String(body || '').trim()
  if (!text) throw new GitError('Write a comment first')
  if (!Number.isInteger(+line) || +line < 1) throw new GitError('bad line')
  const f = String(file || '')
  if (!f) throw new GitError('file is required')
  const { w, via } = await itemTarget(it)
  if (w.kind === 'bitbucket') {
    // the new side's line ("to"), or the old side's ("from")
    const inline = { path: f, [side === 'old' ? 'from' : 'to']: +line }
    await forgeApi(w, 'POST', `${bbPr(w.path, w.number)}/comments`, { body: { content: { raw: text }, inline } })
    return { ok: true }
  }
  const mat = await reviewMaterial(it)
  if (w.kind === 'github') {
    const fields = { body: text, commit_id: mat.headSha, path: f, line: +line, side: side === 'old' ? 'LEFT' : 'RIGHT' }
    const p = `repos/${w.path}/pulls/${w.number}/comments`
    if (via === 'git') await forgeApi(w, 'POST', '/' + p, { body: fields })
    else {
      const r = await forgeCli(w.host, 'gh', ['api', '--hostname', w.host, p, '-f', `body=${text}`, '-f', `commit_id=${mat.headSha}`, '-f', `path=${f}`, '-F', `line=${+line}`, '-f', `side=${fields.side}`], { timeout: 60_000 })
      if (r.code !== 0) throw cliFail(r, 'could not post the comment')
    }
    return { ok: true }
  }
  const d = mat.diffRefs || {}
  const oldPath = mat.changes?.find((c) => c.new_path === f)?.old_path || f // renamed files keep their old name on the old side
  const position = { position_type: 'text', base_sha: d.base_sha, start_sha: d.start_sha, head_sha: d.head_sha, new_path: f, old_path: oldPath, [side === 'old' ? 'old_line' : 'new_line']: +line }
  const p = `${w.mr}/discussions`
  if (via === 'git') await forgeApi(w, 'POST', '/' + p, { body: { body: text, position } })
  else {
    const args = ['api', '--hostname', w.host, '-X', 'POST', p, '-f', `body=${text}`, ...Object.entries(position).flatMap(([k, v]) => [typeof v === 'number' ? '-F' : '-f', `position[${k}]=${v}`])]
    const r = await forgeCli(w.host, 'glab', args, { timeout: 60_000 })
    if (r.code !== 0) throw cliFail(r, 'could not post the comment')
  }
  return { ok: true }
}

// ---------- files in the working tree (conflict resolution) ----------
/**
 * The real path of a working-tree file. Symlinks are resolved (for a new file: its nearest existing
 * folder), so a link pointing outside the repository cannot be read or written through.
 */
async function workPath(repo, file) {
  const P = hpath()
  const top = await fsx.realpath(P.resolve((await paths(repo)).toplevel))
  const real = await fsx.realpath(P.resolve(top, String(file)))
  const cmp = (x) => (process.platform === 'win32' && !currentHost() ? x.toLowerCase() : x)
  if (!cmp(real + P.sep).startsWith(cmp(top + P.sep)) || cmp(real) === cmp(top)) throw new GitError('That file is outside the repository')
  return real
}

// ---------- operations exposed to the panel ----------

const ops = {
  status: (r) => status(r),
  diff: (r, a) => diff(r, a),
  fileImage: (r, a) => fileImage(r, a),
  stage: (r, a) => git(r, ['add', '-A', '--', ...files(a.files)]),
  stageAll: (r) => git(r, ['add', '-A']),
  unstage: async (r, a) => {
    const hasHead = await git(r, ['rev-parse', '--verify', '-q', 'HEAD'], { okCodes: [0, 1] })
    return hasHead.trim()
      ? git(r, ['restore', '--staged', '--', ...files(a.files)])
      : git(r, ['rm', '--cached', '-r', '-q', '--', ...files(a.files)])
  },
  unstageAll: async (r) => {
    const hasHead = await git(r, ['rev-parse', '--verify', '-q', 'HEAD'], { okCodes: [0, 1] })
    return hasHead.trim() ? git(r, ['reset', '-q']) : git(r, ['rm', '--cached', '-r', '-q', '.'])
  },
  discard: async (r, a) => {
    const tracked = a.files || []
    const untracked = a.untracked || []
    // from the index, so staged parts of the same file survive (and newly added files work)
    if (tracked.length) await git(r, ['restore', '--worktree', '--', ...tracked])
    if (untracked.length) await git(r, ['clean', '-f', '-d', '--', ...untracked])
    return ''
  },
  useSide: async (r, a) => {
    const side = a.side === 'theirs' ? '--theirs' : '--ours'
    await git(r, ['checkout', side, '--', String(a.file)])
    return git(r, ['add', '--', String(a.file)])
  },
  commit: async (r, a) => {
    const args = ['commit', '-F', '-']
    if (a.amend) args.push('--amend')
    if (a.signoff) args.push('--signoff')
    if (a.all) args.push('-a')
    if (a.allowEmpty) args.push('--allow-empty')
    const msg = String(a.message || '')
    if (!msg.trim()) throw new GitError('commit message is empty')
    const out = await git(r, args, { input: msg })
    if (a.push) {
      // the commit is made: a failed push must not look like a failed commit
      try {
        await push(r, {})
      } catch (e) {
        return { committed: true, output: out, pushError: e.message }
      }
    }
    return out
  },
  lastMessage: (r) => git(r, ['log', '-1', '--format=%B'], { okCodes: [0, 128] }),

  log: (r, a) => log(r, a),
  commitShow: (r, a) => commitShow(r, a),
  commitFileDiff: (r, a) => commitFileDiff(r, a),

  refs: (r) => refs(r),
  checkout: async (r, a) => {
    let ref = req(a.ref, 'ref')
    let local = null
    if (a.track) {
      // origin/x when a local x already exists: switch to the local branch (as Git Extensions does)
      // and report how the two compare, so the panel can offer a fast-forward.
      const name = ref.replace(/^[^/]+\//, '')
      const exists = (await git(r, ['rev-parse', '--verify', '-q', `refs/heads/${name}`], { okCodes: [0, 1] })).trim()
      if (exists) {
        const [behind, ahead] = (await git(r, ['rev-list', '--left-right', '--count', `${ref}...${name}`])).trim().split(/\s+/).map(Number)
        local = { name, remote: ref, ahead, behind }
        ref = name
        a = { ...a, track: false }
      }
    }
    const args = ['switch']
    if (a.discard) args.push('--discard-changes')
    else if (a.merge) args.push('--merge')
    // A remote branch: create a local tracking branch with the same name.
    if (a.track) args.push('--track')
    else if (a.detach) args.push('--detach')
    args.push(ref)
    let stashed = false
    let stashSha = null
    if (a.stash) {
      const dirty = (await git(r, ['status', '--porcelain'])).trim()
      if (dirty) {
        await git(r, ['stash', 'push', '--include-untracked', '-m', `Auto stash before switching to ${ref}`])
        stashSha = (await git(r, ['rev-parse', '--verify', '-q', 'refs/stash'], { okCodes: [0, 1] })).trim() || null
        stashed = true
      }
    }
    // Pop exactly the stash made above (another one may have been pushed meanwhile).
    const restore = async () => {
      const list = (await git(r, ['stash', 'list', '--format=%H']).catch(() => '')).split('\n').filter(Boolean)
      const i = stashSha ? list.indexOf(stashSha) : 0
      const ref = `stash@{${Math.max(i, 0)}}`
      if (i < 0) return `your changes are kept in stash ${stashSha.slice(0, 7)}`
      try {
        await git(r, ['stash', 'pop', ref])
        return null
      } catch {
        return `your changes are kept in ${ref} (${(stashSha || '').slice(0, 7)})`
      }
    }
    try {
      await git(r, args)
    } catch (e) {
      if (stashed) {
        const kept = await restore()
        if (kept) e.message += `\nCould not restore your changes: ${kept}.`
      }
      const inUse = e.message.match(/(?:already (?:checked out|used by worktree) at|is already used by worktree at) '([^']+)'/)
      if (inUse) throw Object.assign(new GitError(`${ref} is checked out in another worktree:\n${inUse[1]}`), { data: { kind: 'in-worktree', path: inUse[1] } })
      if (/would be overwritten|Please commit your changes or stash them/i.test(e.message))
        throw Object.assign(new GitError('You have changes that this checkout would overwrite.'), { data: { kind: 'dirty' } })
      throw e
    }
    // Reset with "also delete untracked files": only once the switch worked
    if (a.discard && a.clean) await git(r, ['clean', '-f', '-d'])
    if (stashed) {
      const kept = await restore()
      if (kept) return { switched: true, stashKept: true, stashMessage: `Switched, but ${kept}.`, local } // conflicts: the stash stays for the person to apply
    }
    return { switched: true, stashed, local }
  },
  branchCreate: (r, a) => {
    const name = req(a.name, 'branch name')
    const args = a.checkout ? ['switch', '-c', name] : ['branch', name]
    if (a.start) args.push(req(a.start, 'start point'))
    return git(r, args)
  },
  branchRename: (r, a) => git(r, ['branch', '-m', req(a.from, 'branch'), req(a.to, 'new name')]),
  branchDelete: (r, a) => git(r, ['branch', a.force ? '-D' : '-d', req(a.name, 'branch')]),
  remoteBranchDelete: (r, a) =>
    git(r, ['push', req(a.remote, 'remote'), '--delete', req(a.name, 'branch')], net),
  setUpstream: (r, a) =>
    git(r, ['branch', `--set-upstream-to=${req(a.upstream, 'upstream')}`, req(a.branch, 'branch')]),
  merge: (r, a) => {
    const args = ['merge']
    if (a.squash) args.push('--squash')
    else if (a.noFf) args.push('--no-ff')
    else if (a.ffOnly) args.push('--ff-only')
    if (a.noCommit && !a.squash) args.push('--no-commit')
    args.push(req(a.ref, 'ref'))
    return git(r, args)
  },
  rebase: (r, a) => git(r, ['rebase', req(a.onto, 'branch')]),
  abort: async (r) => {
    const s = await repoState(r)
    if (!s) throw new GitError('nothing to abort')
    return git(r, [s, '--abort'])
  },
  continue: async (r) => {
    const s = await repoState(r)
    if (!s) throw new GitError('nothing to continue')
    // core.editor=true keeps git from opening an editor for the merge message (GIT_EDITOR too: see editorEnv)
    return git(r, ['-c', 'core.editor=true', s, '--continue'])
  },
  skip: async (r) => {
    const s = await repoState(r)
    if (s !== 'rebase' && s !== 'cherry-pick' && s !== 'revert')
      throw new GitError('skip only applies to rebase, cherry-pick or revert')
    return git(r, [s, '--skip'])
  },
  // noCommit applies the change without committing; a merge commit is picked or reverted against its first parent.
  cherryPick: (r, a) =>
    git(r, ['cherry-pick', ...(a.noCommit ? ['-n'] : []), ...(a.mainline ? ['-m', '1'] : []), req(a.hash, 'hash')]),
  revert: (r, a) =>
    git(r, ['revert', a.noCommit ? '-n' : '--no-edit', ...(a.mainline ? ['-m', '1'] : []), req(a.hash, 'hash')]),
  /** How two refs compare: commits only in `a` (ahead) and only in `b` (behind). */
  aheadBehind: async (r, a) => {
    const [ahead, behind] = (await git(r, ['rev-list', '--left-right', '--count', `${req(a.a, 'first ref')}...${req(a.b, 'second ref')}`])).trim().split(/\s+/).map(Number)
    return { ahead, behind }
  },
  reset: (r, a) => {
    const mode = ['soft', 'mixed', 'hard', 'keep', 'merge'].includes(a.mode) ? a.mode : 'mixed'
    return git(r, ['reset', `--${mode}`, req(a.hash, 'commit')])
  },
  /** A fixup! or squash! commit of the staged changes, for a later autosquash rebase. */
  fixupCommit: (r, a) => git(r, ['commit', `--${a.kind === 'squash' ? 'squash' : 'fixup'}=${req(a.hash, 'commit')}`, '--no-edit']),
  tagCreate: (r, a) => {
    const args = ['tag']
    if (a.message) args.push('-a', '-m', String(a.message))
    args.push(req(a.name, 'tag name'))
    if (a.hash) args.push(req(a.hash, 'commit'))
    return git(r, args)
  },
  tagDelete: (r, a) => git(r, ['tag', '-d', req(a.name, 'tag')]),
  tagPush: (r, a) => git(r, ['push', req(a.remote || 'origin', 'remote'), `refs/tags/${req(a.name, 'tag')}`], net),

  // a.timeout (s): Repo Overview fetches many at once and gives up on a slow remote sooner
  fetch: (r, a = {}) => git(r, ['fetch', '--all', ...(a.prune === false ? [] : ['--prune'])], a.timeout ? { timeout: Math.min(110, Math.max(10, +a.timeout || 45)) * 1000 } : net),
  pull: (r, a = {}) =>
    git(r, ['pull', a.rebase ? '--rebase' : a.ffOnly ? '--ff-only' : '--no-rebase'], net),
  push: (r, a) => push(r, a),

  stashList: (r) => stashList(r),
  stashSave: (r, a = {}) => {
    const args = ['stash', 'push']
    if (a.untracked) args.push('--include-untracked')
    if (a.keepIndex) args.push('--keep-index')
    if (a.message) args.push('-m', String(a.message))
    return git(r, args)
  },
  stashApply: (r, a) =>
    git(r, ['stash', 'apply', '--index', stashRef(a.ref)]).catch((e) => {
      // conflicts in the files themselves: report them; only an index-only failure retries without --index
      if (!/Conflicts in index|could not restore index|--index/i.test(e.message)) throw e
      return git(r, ['stash', 'apply', stashRef(a.ref)])
    }),
  stashPop: (r, a) => git(r, ['stash', 'pop', stashRef(a.ref)]),
  stashDrop: (r, a) => git(r, ['stash', 'drop', stashRef(a.ref)]),
  stashShow: async (r, a) =>
    trunc(await git(r, ['stash', 'show', '-p', '--include-untracked', '--no-color', stashRef(a.ref)]).catch(
      () => git(r, ['stash', 'show', '-p', '--no-color', stashRef(a.ref)])
    )),

  worktrees: async (r) => (await worktrees(r)).map((w) => ({ ...w, path: toLocator(w.path) })),
  worktreeAdd: (r, a) => worktreeAdd(r, a),
  worktreeRemove: async (r, a) => {
    const p = req(a.path, 'path')
    const w = await findByPath(await worktrees(r), p, r)
    if (!w) return { removed: true, alreadyGone: true } // removed elsewhere meanwhile: nothing to do
    if (w.main) throw new GitError('The main worktree cannot be removed')
    const key = norm(w.path)
    const listed = async () => (await worktrees(r)).find((x) => norm(x.path) === key) || null
    const reasons = []
    const done = async (extra = {}) => {
      // Git's own list is the truth: never report success while git still has the worktree.
      let still = await listed()
      if (still?.prunable || (still && !(await fsx.exists(hpath().join(w.path, '.git'))))) {
        await git(r, ['worktree', 'prune']).catch(() => {})
        still = await listed()
      }
      if (still) throw new GitError(`Git still lists this worktree.\n${reasons.join('\n') || 'It may be locked or in use by another program.'}`)
      // force removes a dirty worktree; only forceBranch deletes an unmerged branch (-D)
      if (a.deleteBranch && w.branch) {
        try {
          await git(r, ['branch', a.forceBranch ? '-D' : '-d', w.branch])
          extra.branchDeleted = w.branch
        } catch (e) {
          extra.branchKept = e.message.split('\n')[0]
        }
      }
      return { removed: true, leftover: await fsx.exists(w.path), ...extra }
    }
    // A worktree whose folder is gone or no longer linked ("missing"): drop its stale record.
    // Files left in the folder are not touched.
    if (w.prunable) return done({ pruned: true })

    // A worktree Orca shows as a workspace: let Orca remove it first. It stops the workspace's
    // terminals (on Windows git cannot delete a folder a terminal is still in) and drops it from the sidebar.
    // (Orca's CLI names worktrees on this machine by path; one on a remote host is removed with git there)
    const ws = ORCA && !currentHost() ? await findByPath(await listWorkspaces(ORCA), w.path) : null
    if (ws) {
      const cli = ['worktree', 'rm', '--worktree', `path:${ws.path}`, '--json']
      if (a.force) cli.push('--force')
      const res = await runProc(ORCA_BIN, cli, { timeout: 60_000 })
      forgetFocusCaches()
      let out = null
      try {
        out = JSON.parse(res.stdout)
      } catch {}
      const msg = out?.ok ? '' : out?.error?.message || res.stderr.trim()
      if (!a.force && /modified|untracked|dirty|uncommitted|changes/i.test(msg))
        throw new GitError(`${msg}\nTick "Force" to remove it anyway.`)
      if (msg) reasons.push(`Orca: ${msg}`)
      if (!(await listed())) return done({ viaOrca: true })
      // Orca dropped its record (or could not find it) but git still has the worktree: git removes it.
    }
    const args = ['worktree', 'remove']
    if (a.force) args.push('--force')
    if (a.force && w.locked) args.push('--force') // a locked worktree needs it twice
    try {
      await git(r, [...args, w.path])
    } catch (e) {
      if (!a.force && /modified|untracked|use --force/i.test(e.message)) throw e // the panel offers "remove anyway"
      reasons.push(`git: ${e.message}`)
    }
    return done()
  },
  worktreePrune: (r) => git(r, ['worktree', 'prune', '-v']),
  worktreeLock: (r, a) => git(r, ['worktree', a.unlock ? 'unlock' : 'lock', req(a.path, 'path')]),

  remotes: async (r) => {
    const raw = await git(r, ['remote', '-v'])
    const map = {}
    for (const line of raw.split('\n')) {
      const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/)
      if (m) (map[m[1]] ||= { name: m[1] })[m[3]] = m[2]
    }
    return Object.values(map)
  },
  remoteAdd: (r, a) => git(r, ['remote', 'add', req(a.name, 'name'), req(a.url, 'url')]),
  remoteRemove: (r, a) => git(r, ['remote', 'remove', req(a.name, 'name')]),
  remoteSetUrl: (r, a) => git(r, ['remote', 'set-url', req(a.name, 'name'), req(a.url, 'url')]),

  configList: (r, a) => configList(r, a),
  configSet: (r, a) => configSet(r, a),
  configUnset: (r, a) => configUnset(r, a),

  ciStatus: (r, a) => ciStatus(r, a),
  pipelines: (r, a) => pipelines(r, a),
  pipelineJobs: (r, a) => pipelineJobs(r, a),
  jobLog: (r, a) => jobLog(r, a),
  pipelineAct: (r, a) => pipelineAct(r, a),
  readWorkFile: async (r, a) => {
    const p = await workPath(r, a.file)
    const buf = await fsx.read(p)
    if (buf.length > 4 * 1024 * 1024) throw new GitError('The file is too large to resolve here')
    return buf.toString('utf8')
  },
  writeWorkFile: async (r, a) => {
    const p = await workPath(r, a.file)
    const P = hpath()
    await fsx.mkdirp(P.dirname(p))
    await fsx.write(p, String(a.text ?? ''))
    if (a.stage) {
      const top = await fsx.realpath((await paths(r)).toplevel)
      await git(top, ['add', '--', P.relative(top, p).replace(/\\/g, '/')])
    }
    return ''
  },
  branchCleanup: async (r) => {
    const head = await headInfo(r)
    let base = (await git(r, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { okCodes: [0, 1] })).trim().replace(/^origin\//, '')
    const locals = (await git(r, ['for-each-ref', '--format=%(refname:short)%09%(upstream:track)', 'refs/heads'])).split('\n').filter(Boolean).map((l) => l.split('\t'))
    const names = locals.map(([n]) => n)
    if (!base || !names.includes(base)) base = ['main', 'master', 'develop', 'dev'].find((b) => names.includes(b)) || head.branch
    const keep = new Set([head.branch, base].filter(Boolean))
    const merged = base ? (await git(r, ['branch', '--merged', base, '--format=%(refname:short)'])).split('\n').filter((b) => b && !keep.has(b)) : []
    const gone = locals.filter(([n, t]) => t === '[gone]' && !keep.has(n)).map(([n]) => n)
    return { base, current: head.branch, merged, gone }
  },
  branchDeleteMany: async (r, a) => {
    const results = []
    for (const name of a.names || []) {
      const n = req(name, 'branch')
      try {
        await git(r, ['branch', a.force?.includes(n) ? '-D' : '-d', n])
        results.push({ name: n, ok: true })
      } catch (e) {
        results.push({ name: n, ok: false, error: e.message.split('\n')[0] })
      }
    }
    return results
  },
  undoInfo: async (r) => {
    if (await repoState(r)) return { blocked: 'Finish or abort the operation in progress first' }
    const raw = await git(r, ['reflog', '-2', `--format=%H${SEP}%gs${SEP}%ct`], { okCodes: [0, 128] }).catch(() => '')
    const [now, prev] = raw.split('\n').filter(Boolean).map((l) => {
      const [hash, subject, time] = l.split(SEP)
      return { hash, subject, time: +time }
    })
    if (!now || !prev) return { blocked: 'Nothing to undo' }
    const s = now.subject
    const base = { what: s, at: now.time, head: now.hash }
    const short = (h) => h.slice(0, 7)
    // checkout: switch back instead of moving any branch
    const co = s.match(/^checkout: moving from (\S+) to (\S+)$/)
    if (co) {
      const from = co[1]
      const isBranch = !!(await git(r, ['rev-parse', '--verify', '-q', `refs/heads/${from}`], { okCodes: [0, 1] })).trim()
      const switchTo = isBranch ? from : prev.hash
      return { ...base, to: prev.hash, mode: 'switch', switchTo, detach: !isBranch, description: isBranch ? `Switches back to ${from}. No branch moves; uncommitted changes go along.` : `Checks out ${short(prev.hash)} again (detached). No branch moves.` }
    }
    // rebase (also pull --rebase): back to where the branch was before it, from the branch's own reflog
    if (/^(rebase|pull --rebase)\b.*\(finish\)/.test(s) || /^rebase.*\(finish\)/.test(s)) {
      const { branch } = await headInfo(r)
      if (!branch) return { blocked: 'The rebase left HEAD detached; use the Reflog tab to go back' }
      const top = (await git(r, ['reflog', '-1', `--format=%gs`, `refs/heads/${branch}`]).catch(() => '')).trim()
      if (!/rebase/.test(top)) return { blocked: `Can't find where ${branch} was before the rebase; use the Reflog tab` }
      const to = (await git(r, ['rev-parse', '--verify', '-q', `refs/heads/${branch}@{1}`], { okCodes: [0, 1] })).trim()
      if (!to) return { blocked: `Can't find where ${branch} was before the rebase; use the Reflog tab` }
      return { ...base, to, mode: 'keep', description: `${branch} goes back to ${short(to)}, where it was before the rebase. Uncommitted changes are kept.` }
    }
    if (/^commit/.test(s)) return { ...base, to: prev.hash, mode: 'soft', description: `The branch goes back to ${short(prev.hash)}. The commit's changes stay staged, ready to commit again.` }
    if (/^(reset|merge|pull)\b/.test(s)) return { ...base, to: prev.hash, mode: 'keep', description: `The branch goes back to ${short(prev.hash)}. Uncommitted changes are kept.` }
    return { blocked: `"${s.split(':')[0]}" can't be undone automatically; use the Reflog tab` }
  },
  undoLast: async (r) => {
    const u = await ops.undoInfo(r)
    if (u.blocked) throw new GitError(u.blocked)
    const cur = (await git(r, ['rev-parse', 'HEAD'])).trim()
    if (cur !== u.head) throw new GitError('The repository changed meanwhile; look again before undoing')
    if (u.mode === 'switch') await git(r, ['switch', ...(u.detach ? ['--detach'] : []), u.switchTo])
    else await git(r, ['reset', `--${u.mode}`, u.to])
    return u
  },
  init: (_r, a) => git(req(a.path, 'path'), ['init']),
  clone: async (_r, a) => {
    const url = req(a.url, 'url')
    const P = hpath()
    const dir = P.resolve(req(a.path, 'folder'))
    await fsx.mkdirp(P.dirname(dir))
    await git(P.dirname(dir), ['clone', ...(a.recursive ? ['--recurse-submodules'] : []), url, dir], net)
    return toLocator(dir)
  },

  // Hunks: the panel sends a patch made of one file header and one hunk.
  applyPatch: (r, a) => {
    const args = ['apply', '--recount', '--whitespace=nowarn']
    if (a.cached) args.push('--cached')
    if (a.reverse) args.push('--reverse')
    args.push('-')
    return git(r, args, { input: String(a.patch || '') })
  },
  ignore: async (r, a) => {
    const line = String(a.pattern || '').trim()
    if (!line) throw new GitError('pattern is required')
    if (/[\r\n]/.test(line)) throw new GitError('one pattern per line, please')
    const file = hpath().join((await paths(r)).toplevel, '.gitignore')
    const cur = await fsx.read(file, 'utf8').catch(() => '')
    if (!cur.split(/\r?\n/).includes(line)) await fsx.write(file, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + line + '\n')
    return ''
  },

  blame: async (r, a) => {
    const args = ['blame', '--porcelain']
    if (a.rev) args.push(req(a.rev, 'revision'))
    args.push('--', String(a.file))
    const raw = await git(r, args)
    const meta = {}
    const lines = []
    let cur = null
    for (const l of raw.split('\n')) {
      if (/^[0-9a-f]{40} \d+ \d+/.test(l)) cur = meta[l.slice(0, 40)] ||= { hash: l.slice(0, 40) }
      else if (l.startsWith('\t')) lines.push({ h: cur.hash, t: l.slice(1) })
      else if (cur) {
        const sp = l.indexOf(' ')
        const k = l.slice(0, sp)
        const v = l.slice(sp + 1)
        if (k === 'author') cur.author = v
        else if (k === 'author-time') cur.time = +v
        else if (k === 'summary') cur.summary = v
      }
    }
    return { commits: meta, lines: lines.slice(0, 20000) }
  },
  showFile: async (r, a) => trunc(await git(r, ['show', `${req(a.rev, 'revision')}:${String(a.file)}`])),
  treeFiles: async (r, a) =>
    (await git(r, ['ls-tree', '-r', '--name-only', '-z', req(a.rev, 'revision')])).split('\0').filter(Boolean).slice(0, 20000),

  compare: async (r, a) => {
    const x = req(a.a, 'first revision')
    const y = req(a.b, 'second revision')
    const files = parseNameStatus(await git(r, ['diff', '--name-status', '-M', '-z', x, y]))
    const counts = (await git(r, ['rev-list', '--left-right', '--count', `${x}...${y}`]).catch(() => '0 0')).trim().split(/\s+/)
    return { files, behind: +counts[0] || 0, ahead: +counts[1] || 0 }
  },
  compareFileDiff: async (r, a) =>
    trunc(await git(r, ['diff', '--no-color', '-M', req(a.a, 'first revision'), req(a.b, 'second revision'), '--', String(a.file)])),

  reflog: async (r) => {
    const raw = await git(r, ['reflog', '-n', '300', `--format=%H${SEP}%gd${SEP}%gs${SEP}%ct`], { okCodes: [0, 128] })
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [hash, ref, subject, time] = l.split(SEP)
        return { hash, ref, subject, time: +time }
      })
  },

  bisect: (r, a) => {
    const act = a.action
    if (!['start', 'good', 'bad', 'skip', 'reset'].includes(act)) throw new GitError('invalid bisect action')
    const args = ['bisect', act]
    if (a.rev && act !== 'reset') args.push(req(a.rev, 'revision'))
    return git(r, args)
  },

  cleanPreview: async (r, a) =>
    (await git(r, ['clean', '-n', '-d', ...(a.ignored ? ['-x'] : [])]))
      .split('\n')
      .filter(Boolean)
      .map((l) => l.replace(/^Would remove /, '')),
  clean: (r, a) => git(r, ['clean', '-f', '-d', ...(a.ignored ? ['-x'] : [])]),
  gc: async (r) => {
    await git(r, ['gc', '--quiet'], { timeout: 110_000 })
    return git(r, ['count-objects', '-vH'])
  },

  submodules: async (r) => {
    if (!(await fsx.exists(hpath().join((await paths(r)).toplevel, '.gitmodules')))) return []
    const raw = await git(r, ['submodule', 'status', '--recursive'], { okCodes: [0, 128] })
    const states = { ' ': 'ok', '+': 'changed', '-': 'not initialized', U: 'conflict' }
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const m = l.match(/^([ +\-U])([0-9a-f]+) (\S+)(?: \((.*)\))?/)
        return m ? { state: states[m[1]], hash: m[2], path: m[3], describe: m[4] || '' } : null
      })
      .filter(Boolean)
  },
  submoduleUpdate: (r) => git(r, ['submodule', 'update', '--init', '--recursive'], net),

  formatPatch: (r, a) => git(r, ['format-patch', '-1', '--stdout', req(a.hash, 'hash')]),
  rewordLast: (r, a) => {
    const msg = String(a.message || '')
    if (!msg.trim()) throw new GitError('message is empty')
    return git(r, ['commit', '--amend', '--only', '-F', '-'], { input: msg })
  },
  squashSince: async (r, a) => {
    const base = req(a.base, 'base commit')
    // exit 0 = ancestor; 1 = not (git() rejects on 1 since only 0 is ok)
    const isAncestor = await git(r, ['merge-base', '--is-ancestor', base, 'HEAD']).then(() => true, () => false)
    if (!isAncestor) throw new GitError('That commit is not in the current branch, so there is nothing to squash onto it')
    const msg = String(a.message || '')
    if (!msg.trim()) throw new GitError('message is empty')
    if ((await git(r, ['status', '--porcelain', '--untracked-files=no'])).trim())
      throw new GitError('Commit or stash your changes before squashing')
    const before = (await git(r, ['rev-parse', 'HEAD'])).trim()
    await git(r, ['reset', '--soft', base])
    try {
      return await git(r, ['commit', '-F', '-'], { input: msg })
    } catch (e) {
      await git(r, ['reset', '--soft', before]).catch(() => {}) // put the branch back as it was
      throw e
    }
  },
  conflictText: async (r, a) => {
    const f = String(a.file || '')
    if (!f || f.startsWith('-')) throw new GitError('bad file')
    const stage = (n) => git(r, ['show', `:${n}:${f}`]).catch(() => '')
    const [base, ours, theirs] = await Promise.all([stage(1), stage(2), stage(3)])
    // the three sides as files where git runs (a temp folder there)
    const dir = await fsx.mkdtemp('orca-git-cf-')
    try {
      const P = hpath()
      const p = async (n, t) => (await fsx.write(P.join(dir, n), t), P.join(dir, n))
      const [o, b, t] = await Promise.all([p('ours', ours), p('base', base), p('theirs', theirs)])
      const out = await git(r, ['merge-file', '-p', '--diff3', '-L', 'current', '-L', 'base', '-L', 'incoming', o, b, t], { okCodes: Array.from({ length: 128 }, (_, i) => i) })
      return { text: out, hasBase: !!base }
    } finally {
      await fsx.rm(dir, { recursive: true }).catch(() => {})
    }
  },
  gitLog: async () => CMD_LOG.slice(-100),
  commitCheck: (r) => commitCheck(r),
  rebaseTodo: async (r, a) => {
    const raw = await git(r, ['log', '--reverse', `--format=%H${SEP}%s`, `${req(a.base, 'base')}..HEAD`])
    return raw
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [hash, subject] = l.split(SEP)
        return { hash, subject }
      })
  },
  rebaseInteractive: async (r, a) => {
    const base = req(a.base, 'base')
    const ACTIONS = new Set(['pick', 'squash', 'fixup', 'drop', 'reword'])
    // kept until the rebase is over: a reword after a conflict still needs its message file
    for (const t of a.todo || []) if (!ACTIONS.has(t.action) || !/^[0-9a-f]{7,40}$/.test(t.hash)) throw new GitError('invalid rebase plan')
    if (!(a.todo || []).length) throw new GitError('nothing to rebase')
    // kept where git runs (this machine or the remote host) until the rebase is over
    const P = hpath()
    const dir = await fsx.mkdtemp('orca-git-rebase-')
    const q = (p) => '"' + p.replace(/\\/g, '/') + '"'
    try {
      let n = 0
      const lines = []
      for (const t of a.todo) {
        const msg = t.action === 'reword' ? String(t.message || '').trim() : ''
        if (t.action !== 'reword') lines.push(`${t.action} ${t.hash}`)
        else if (!msg) lines.push(`pick ${t.hash}`)
        else {
          const mf = P.join(dir, `msg${n++}.txt`)
          await fsx.write(mf, msg + '\n')
          lines.push(`pick ${t.hash}\nexec git commit --amend --allow-empty -F ${q(mf)}`)
        }
      }
      const file = P.join(dir, 'todo.txt')
      await fsx.write(file, lines.join('\n') + '\n')
      // Git runs the sequence editor with the todo file's path; it copies our plan over it.
      if (currentHost()) {
        // on a remote host git's own sh does it: no Node there
        return await git(r, ['-c', `sequence.editor=cp ${q(file)}`, '-c', 'core.editor=true', 'rebase', '-i', base])
      }
      const script = P.join(dir, 'seq-editor.cjs')
      await fsx.write(script, "require('fs').copyFileSync(process.env.ORCA_GIT_TODO, process.argv[2])\n")
      return await git(r, ['-c', `sequence.editor=${q(process.execPath)} ${q(script)}`, '-c', 'core.editor=true', 'rebase', '-i', base], {
        env: { ELECTRON_RUN_AS_NODE: '1', ORCA_GIT_TODO: file }
      })
    } finally {
      if (!(await repoState(r).catch(() => null))) await fsx.rm(dir, { recursive: true }).catch(() => {})
    }
  }
}

const READ_ONLY_OPS = new Set(['fileImage', 
  'status', 'diff', 'log', 'commitShow', 'commitFileDiff', 'refs', 'worktrees', 'stashList', 'stashShow', 'remotes',
  'configList', 'blame', 'showFile', 'treeFiles', 'compare', 'compareFileDiff', 'reflog', 'cleanPreview', 'submodules',
  'aheadBehind', 'rebaseTodo', 'lastMessage', 'formatPatch', 'ciStatus', 'pipelines', 'pipelineJobs', 'jobLog', 'readWorkFile', 'branchCleanup', 'undoInfo', 'conflictText', 'gitLog', 'commitCheck'
])
const NO_REPO_OK = new Set(['configList', 'configSet', 'configUnset', 'init', 'clone'])

let ORCA = null

/**
 * The panel names a repository on a remote host by a locator ("ssh://host/path"), in `repo`, `path`
 * or an argument. Unwrap them to plain paths there and say which host the request runs on.
 */
const MANY_HOSTS = new Set(['repos.tagPatterns', 'repos.tagPlan', 'repos.tagApply'])
function unwrapRequest(input) {
  let host
  const strip = (v) => {
    if (!isLocator(v)) return v
    const l = parseLocator(v)
    if (host !== undefined && host !== l.host) throw new GitError('One request cannot work on two machines at once')
    host = l.host
    return l.path
  }
  const level = (o) =>
    o && typeof o === 'object' && !Array.isArray(o)
      ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Array.isArray(v) ? v.map(strip) : strip(v)]))
      : o
  let out = level(input)
  if (out?.args) out = { ...out, args: level(out.args) }
  return { host: host ?? null, input: out }
}

let nowFn = () => Date.now()
const now = () => nowFn()
let budget = createBudget({ now })
let cache = null
let cacheSalt = null
let saltP = null
let inboxChanged = () => {}
const viaHints = new Map() // exec|host -> 'cli' | 'git'
const kindHints = new Map() // exec|host -> 'github' | 'gitlab' | 'bitbucket'
const viaRefreshInFlight = new Set()
const pendingMetaWrites = new Set()
const blockedLogins = new Map() // loginPrefix -> blockEpoch
let blockEpoch = 0
let cacheClearGen = 0
const clearedError = () => Object.assign(new GitError('Cache cleared'), { cacheCleared: true })

function cacheOff() {
  return process.env.GITX_CACHE === 'off' && !process.env.GITX_CACHE_DIR
}

const LOCAL_EXEC = 'local'
const REMOTE_EXEC_PREFIX = 'ssh:'

function execKey() {
  const h = currentHost()
  return h ? `${REMOTE_EXEC_PREFIX}${h}` : LOCAL_EXEC
}

function execToHost(exec) {
  if (!exec || exec === LOCAL_EXEC) return null
  return exec.startsWith(REMOTE_EXEC_PREFIX) ? exec.slice(REMOTE_EXEC_PREFIX.length) : exec
}

function trackMetaWrite(p) {
  const safe = Promise.resolve(p).catch(() => {})
  pendingMetaWrites.add(safe)
  safe.finally(() => pendingMetaWrites.delete(safe))
  return p
}

async function getSalt() {
  if (cacheSalt) return cacheSalt
  if (saltP) return saltP
  saltP = (async () => {
    if (!cacheOff() && ORCA?.host?.has('storage.get') && ORCA?.host?.has('storage.set')) {
      const stored = await storageGet('cache.salt')
      if (typeof stored === 'string' && stored.length >= 32) {
        cacheSalt = stored
        return cacheSalt
      }
      const s = newSalt()
      await trackMetaWrite(storageSet('cache.salt', s).catch(() => {}))
      cacheSalt = s
      return cacheSalt
    }
    cacheSalt = newSalt()
    return cacheSalt
  })()
  return saltP
}

function glabConfigUser(host) {
  if (process.env.GITLAB_TOKEN || process.env.GITLAB_ACCESS_TOKEN || process.env.OAUTH_TOKEN || process.env.GLAB_TOKEN || process.env.CI_JOB_TOKEN) return null
  const file = process.env.GLAB_CONFIG_DIR ? path.join(process.env.GLAB_CONFIG_DIR, 'config.yml') : path.join(os.homedir(), '.config', 'glab-cli', 'config.yml')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const target = serviceHost(host)
  let inHosts = false
  let hostIndent = -1
  let inTarget = false
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    if (!inHosts) {
      if (indent === 0 && /^hosts\s*:/.test(trimmed)) inHosts = true
      continue
    }
    if (indent === 0) break
    if (hostIndent < 0) hostIndent = indent
    if (indent === hostIndent) {
      const m = trimmed.match(/^(['"]?)(.+)\1\s*:\s*(?:#.*)?$/)
      inTarget = !!(m && serviceHost(m[2]) === target)
      continue
    }
    if (inTarget && indent > hostIndent) {
      const m = trimmed.match(/^user\s*:\s*(.+)$/)
      if (m) {
        let val = m[1].trim()
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1).trim()
        else val = val.replace(/\s+#.*$/, '').trim()
        return val ? `cli:${val}` : null
      }
    }
  }
  return null
}

async function ghConfigUser(host) {
  const h = serviceHost(host)
  const isDotComOrCloud = h === 'github.com' || h === 'github.localhost' || h.endsWith('.ghe.com')
  if (isDotComOrCloud ? process.env.GH_TOKEN || process.env.GITHUB_TOKEN : process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN) return null
  const tool = cliFor('github')
  const r = await runProc(tool, ['config', 'get', 'user', '-h', host], { timeout: 10_000 })
  if (r.code !== 0) return null
  const u = r.stdout.trim().split(/\r?\n/)[0]?.trim()
  return u ? `cli:${u}` : null
}

async function whoFor(h, via, cwd, prefetchedCred) {
  if (!h || !via) return null
  if (via === 'git') {
    const cred = prefetchedCred !== undefined ? prefetchedCred : await gitCredential(h, cwd)
    if (!cred?.token) return null
    return fingerprint(cred.token, await getSalt())
  }
  if (via === 'cli') {
    if (h.kind === 'github') return ghConfigUser(h.host)
    if (h.kind === 'gitlab') return glabConfigUser(h.host)
  }
  return null
}

function persistViaHints() {
  if (cacheOff() || !ORCA?.host?.has('storage.set')) return Promise.resolve()
  const out = Object.fromEntries(viaHints)
  for (const [k, v] of kindHints) out[`kind|${k}`] = v
  return trackMetaWrite(storageSet('via', out).catch(() => {}))
}

async function loadViaHints() {
  viaHints.clear()
  kindHints.clear()
  const stored = await storageGet('via')
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return
  let dropped = false
  for (const [k, v] of Object.entries(stored)) {
    const isKind = k.startsWith('kind|')
    const key = isKind ? k.slice(5) : k
    const sep = key.lastIndexOf('|')
    const exec = sep > 0 ? key.slice(0, sep) : ''
    const validExec = exec === LOCAL_EXEC || (exec.startsWith(REMOTE_EXEC_PREFIX) && exec.length > REMOTE_EXEC_PREFIX.length)
    if (validExec && sep < key.length - 1 && (isKind ? FORGES.includes(v) : v === 'cli' || v === 'git')) {
      if (isKind) kindHints.set(key, v)
      else viaHints.set(key, v)
    } else {
      dropped = true
    }
  }
  if (dropped) await persistViaHints()
}

function saveViaHint(exec, host, route) {
  const k = `${exec}|${host}`
  const prev = viaHints.get(k) || null
  const next = route === 'cli' || route === 'git' ? route : null
  if (prev === next) return
  if (next) viaHints.set(k, next)
  else viaHints.delete(k)
  persistViaHints()
}

function saveKindHint(exec, host, kind) {
  const k = `${exec}|${host}`
  const prev = kindHints.get(k) || null
  const next = FORGES.includes(kind) ? kind : null
  if (prev === next) return
  if (next) kindHints.set(k, next)
  else kindHints.delete(k)
  persistViaHints()
}

function refreshViaHint(h, cwd, oldHint) {
  const exec = execKey()
  const host = serviceHost(h.host)
  const k = `${exec}|${host}`
  if (viaRefreshInFlight.has(k) || stopped) return
  viaRefreshInFlight.add(k)
  budget
    .background(async () => {
      try {
        const cliIn = await cliSignedIn(h.kind, h.host)
        if (stopped) return
        const actual = cliIn ? 'cli' : (await hasGitLogin(h, cwd)) ? 'git' : null
        if (stopped) return
        if (actual !== oldHint) {
          saveViaHint(exec, host, actual)
          inboxChanged({ exec, host, who: null })
        }
      } catch (e) {
        if (e instanceof HoldError) return
      }
    })
    .catch(() => {})
    .finally(() => viaRefreshInFlight.delete(k))
}

async function ctxFor(h, where, via, cwd) {
  if (!h) return null
  const exec = execKey()
  const host = serviceHost(h.host)
  let effVia = via
  if (effVia == null) {
    const hint = !cacheOff() ? viaHints.get(`${exec}|${host}`) || null : null
    if (hint) {
      effVia = hint
      if (cliFor(h.kind)) refreshViaHint(h, cwd, hint)
    } else {
      effVia = await viaFor(h, cwd)
      if (effVia && !cacheOff()) saveViaHint(exec, host, effVia)
    }
  } else if ((effVia === 'cli' || effVia === 'git') && !cacheOff()) {
    saveViaHint(exec, host, effVia)
  }
  if (!effVia) return null
  if (effVia === 'git') {
    const cred = await gitCredential(h, cwd)
    const who = await whoFor(h, 'git', cwd, cred)
    if (!who) return null
    return { exec, host, who, cred, via: 'git', kind: h.kind }
  }
  if (effVia === 'cli') {
    const who = await whoFor(h, 'cli', cwd)
    if (!who) return null
    return { exec, host, who, cred: null, via: 'cli', kind: h.kind }
  }
  return null
}

async function cliIdentityStillMatches(ctx) {
  if (!ctx || ctx.via !== 'cli') return true
  const currentWho = await onHost(execToHost(ctx.exec), () =>
    ctx.kind === 'github' ? ghConfigUser(ctx.host) : ctx.kind === 'gitlab' ? glabConfigUser(ctx.host) : null
  )
  return currentWho === ctx.who
}

const knownLoginExecs = new Map() // host|who -> Set<exec>
const accountIds = new Map() // exec|host|who -> small integer per worker run
let accountRunId = newSalt().slice(0, 16)
let nextAccountId = 0

function accountIdFor(exec, host, who) {
  if (!who) return null
  const k = `${exec}|${host}|${who}`
  let id = accountIds.get(k)
  if (id == null) {
    id = ++nextAccountId
    accountIds.set(k, id)
  }
  return `${accountRunId}:${id}`
}
const blockedHostLogins = new Map() // host|who -> { epoch, blockCount, notifGen, at, message }
const notifiedBlockedInbox = new Map() // exec|host|who -> notifGen
const loginBlockCount = new Map() // host|who -> monotonic count incremented on every blockHost
let blockNotifGen = 0

function hostLoginKey(ctx) {
  if (!ctx?.host || !ctx?.who) return null
  return `${serviceHost(ctx.host)}|${ctx.who}`
}

function loginBlockCounter(ctx) {
  const lk = hostLoginKey(ctx)
  return lk ? loginBlockCount.get(lk) || 0 : 0
}

function getBlockedInfo(ctx) {
  const lk = hostLoginKey(ctx)
  if (!lk) return null
  return blockedHostLogins.get(lk) || (ctx?.exec ? blockedLogins.get(loginPrefix(ctx)) : null) || null
}

function loginExecsKey(host, who) {
  return cacheKey({ exec: '_meta', host, who, kind: 'execs', id: '' })
}

function recordLoginExec(ctx, startClearGen) {
  if (!ctx?.exec || !ctx?.host || !ctx?.who) return
  if (startClearGen !== undefined && cacheClearGen !== startClearGen) return
  const lk = `${serviceHost(ctx.host)}|${ctx.who}`
  let set = knownLoginExecs.get(lk)
  if (!set) {
    set = new Set()
    knownLoginExecs.set(lk, set)
  }
  if (set.has(ctx.exec)) return
  set.add(ctx.exec)
  if (!cacheOff() && cache && !stopped && !hostBlocked(ctx)) {
    const mk = loginExecsKey(serviceHost(ctx.host), ctx.who)
    const prev = cache.get(mk)?.value
    const list = Array.isArray(prev) ? new Set(prev) : new Set()
    if (!list.has(ctx.exec)) {
      list.add(ctx.exec)
      cache.set(mk, [...list], { at: now() })
    }
  }
}

function blockHost(ctx, reason) {
  if (!ctx?.exec || !ctx?.host || !ctx?.who) return
  const sh = serviceHost(ctx.host)
  const lk = `${sh}|${ctx.who}`
  const prevBlk = blockedHostLogins.get(lk) || blockedLogins.get(loginPrefix(ctx))
  const notifGen = prevBlk ? prevBlk.notifGen : ++blockNotifGen
  const msg = reason || `Sign-in error for ${ctx.host} (HTTP 401)`
  const nextCount = (loginBlockCount.get(lk) || 0) + 1
  loginBlockCount.set(lk, nextCount)
  const blk = { epoch: ++blockEpoch, blockCount: nextCount, notifGen, at: now(), message: msg }
  blockedHostLogins.set(lk, blk)

  const seenExecs = new Set([ctx.exec])
  const execs = new Set([ctx.exec, LOCAL_EXEC])
  const memExecs = knownLoginExecs.get(lk)
  if (memExecs)
    for (const ex of memExecs) {
      seenExecs.add(ex)
      execs.add(ex)
    }
  knownLoginExecs.delete(lk)
  if (cache) {
    const mk = loginExecsKey(sh, ctx.who)
    const stored = cache.get(mk)?.value
    if (Array.isArray(stored))
      for (const ex of stored)
        if (typeof ex === 'string' && ex) {
          seenExecs.add(ex)
          execs.add(ex)
        }
    cache.delete(mk)
  }
  const suffix = `|${sh}`
  for (const k of viaHints.keys()) if (k.endsWith(suffix)) execs.add(k.slice(0, -suffix.length))
  for (const k of lastRepoByHost.keys()) if (k.endsWith(suffix)) execs.add(k.slice(0, -suffix.length))
  for (const rec of pipeRecentRepos.values()) if (rec.host === sh) execs.add(rec.exec)
  for (const watch of pipeWatches.values()) if (watch.host === sh) execs.add(watch.exec)

  const maybeNotifyInbox = (ex) => {
    const nk = `${ex}|${sh}|${ctx.who}`
    if (notifiedBlockedInbox.get(nk) === notifGen) return
    notifiedBlockedInbox.set(nk, notifGen)
    inboxChanged({ exec: ex, host: sh, who: ctx.who }, { forcePaint: true })
  }
  for (const ex of execs) {
    const p = loginPrefix({ exec: ex, host: sh, who: ctx.who })
    blockedLogins.set(p, blk)
    cache?.deletePrefix(p)
    for (const k of listDeniedErrors.keys()) if (k.startsWith(p)) listDeniedErrors.delete(k)
    for (const k of listColdErrors.keys()) if (k.startsWith(p)) listColdErrors.delete(k)
    for (const k of listAttemptStartedAt.keys()) if (k.startsWith(p)) listAttemptStartedAt.delete(k)
    if (ex !== ctx.exec && seenExecs.has(ex)) {
      maybeNotifyInbox(ex)
    }
  }
  maybeNotifyInbox(ctx.exec)
  pipesBlockedChanged(ctx, notifGen)
}

function hostBlocked(ctx) {
  if (!ctx?.exec || !ctx?.host || !ctx?.who) return false
  const lk = hostLoginKey(ctx)
  const blk = lk ? blockedHostLogins.get(lk) : null
  if (blk) {
    const p = loginPrefix(ctx)
    if (!blockedLogins.has(p)) blockedLogins.set(p, blk)
    return true
  }
  return blockedLogins.has(loginPrefix(ctx))
}

function clearBlock(ctx, reqEpoch) {
  if (!ctx?.exec || !ctx?.host || !ctx?.who) return
  const sh = serviceHost(ctx.host)
  const lk = `${sh}|${ctx.who}`
  const blk = blockedHostLogins.get(lk) || blockedLogins.get(loginPrefix(ctx))
  if (blk !== undefined && reqEpoch >= blk.epoch) {
    blockedHostLogins.delete(lk)
    const tail = ',' + JSON.stringify([sh, ctx.who]).slice(1, -1) + ','
    for (const k of [...blockedLogins.keys()]) {
      if (k.endsWith(tail)) blockedLogins.delete(k)
    }
    blockedLogins.delete(loginPrefix(ctx))
  }
}

const listDeniedErrors = new Map() // cacheKey -> { at, message, status }
const listColdErrors = new Map() // cacheKey -> { at, message, status }
const coldRefreshInFlight = new Map() // cacheKey -> Promise
const forcedListInFlight = new Map() // cacheKey -> { seq, promise }
const listAttemptStartedAt = new Map() // cacheKey -> ms when last fetch attempt started
const refreshedKeysSinceStart = new Set() // cacheKey -> list refreshed successfully since worker start
const answerRefreshedHosts = new WeakMap() // answer object -> Set<serviceHost>
const answerHostOrder = new WeakMap() // answer object -> Map<serviceHost, order>
let observeSeq = 0
let forceFetchSeq = 0
const bbReqCount = new Map() // exec|host -> total Bitbucket HTTP requests sent
const bbLastPerCycle = new Map() // exec|host -> requests sent by last Bitbucket refresh
let tickReviews = () => Promise.resolve()

function baseInboxInterval() {
  return Number(process.env.GITX_INBOX_INTERVAL) || Number(process.env.GITX_REVIEWS_POLL) || 180_000
}
function inboxInterval(ctx) {
  const base = baseInboxInterval()
  if (ctx?.kind === 'bitbucket' && !process.env.GITX_INBOX_INTERVAL && !process.env.GITX_REVIEWS_POLL) {
    const bk = `${ctx.exec}|${ctx.host}`
    const perCycle = bbLastPerCycle.get(bk) || 0
    if (perCycle > 0) {
      const planned = budget.plan({
        who: bk,
        hourly: BITBUCKET_HOURLY,
        demands: [{ id: 'inbox', base, perCycle }, ...bbWatchDemands(bk)]
      })
      if (planned.inbox) return planned.inbox
    }
  }
  return base
}

function makeTracker() {
  return {
    listCount: 0,
    cachedListCount: 0,
    allFromCache: true,
    oldestAt: Infinity,
    anyFailed: false,
    maxInterval: baseInboxInterval(),
    refreshes: [],
    extrasRefreshes: [],
    signedInHosts: new Set(),
    failedHosts: new Set(),
    directRefreshedHosts: new Set(),
    hostOrder: new Map(), // serviceHost -> observation order when host requests started
    ctxByHost: new Map(), // serviceHost -> ctx resolved during this list call
    hostMeta: new Map() // loginPrefix -> { ctx, host, fromCache, refreshes, keys, allKeys }
  }
}

function recordTrack(track, ctx, r) {
  if (!track || !r) return
  if (r.ignoredForReady) {
    if (r.failed) track.anyFailed = true
    return
  }
  track.listCount++
  if (r.fromCache && !r.miss) track.cachedListCount++
  if (!r.fromCache) track.allFromCache = false
  if (r.at > 0 && r.at < track.oldestAt) track.oldestAt = r.at
  if (r.failed) track.anyFailed = true
  if (r.refresh) track.refreshes.push(r.refresh)
  if (ctx) {
    const iv = inboxInterval(ctx)
    if (iv > track.maxInterval) track.maxInterval = iv
    const key = loginPrefix(ctx)
    let hm = track.hostMeta.get(key)
    if (!hm) {
      hm = { ctx, host: ctx.host, fromCache: true, refreshes: [], keys: [], allKeys: [], staleKeys: [] }
      track.hostMeta.set(key, hm)
    }
    if (!r.fromCache) hm.fromCache = false
    if (r.key && !hm.allKeys.includes(r.key)) hm.allKeys.push(r.key)
    if (r.refresh) {
      hm.refreshes.push(r.refresh)
      if (r.key) {
        hm.keys.push(r.key)
        if (r.fromCache && !r.miss && r.at > 0 && now() - r.at > 2 * iv) {
          hm.staleKeys.push([r.key, r.at, r.changeState])
        }
      }
    }
  }
}

async function listRead(ctx, id, fetch, { force = false, maxAge, composeOnly = false, fromPoll = false, afterActionSeq = 0, startClearGen = cacheClearGen } = {}) {
  if (cacheClearGen !== startClearGen) throw clearedError()
  const interval = maxAge ?? inboxInterval(ctx)
  const pollJitter = Math.min(500, Math.floor(interval * 0.1))
  const effMaxAge = fromPoll ? Math.max(1, interval - pollJitter) : interval
  if (!ctx || cacheOff() || !cache) {
    if (composeOnly) return { value: null, at: 0, failed: false, fromCache: false, refresh: null, miss: true }
    const value = await fetch()
    if (cacheClearGen !== startClearGen) throw clearedError()
    return { value, at: now(), failed: false, fromCache: false, refresh: null }
  }
  const key = cacheKey({ exec: ctx.exec, host: ctx.host, who: ctx.who, kind: 'list', id })
  if (composeOnly) {
    const entry = cache.get(key)
    if (!entry) {
      const de = listDeniedErrors.get(key)
      if (de) return { value: null, at: 0, failed: false, fromCache: true, refresh: null, key, miss: true, ignoredForReady: true, error: Object.assign(new GitError(de.message), { status: 403, cachedDenied: true }) }
      const ce = listColdErrors.get(key)
      if (ce) return { value: null, at: 0, failed: true, fromCache: true, refresh: null, key, miss: true, ignoredForReady: true, error: Object.assign(new GitError(ce.message), { status: ce.status, cachedColdFailed: true }) }
      return { value: null, at: 0, failed: false, fromCache: false, refresh: null, key, miss: true }
    }
    return { value: entry.value, at: entry.at, failed: entry.failed, fromCache: true, refresh: null, key }
  }
  if (force && afterActionSeq > 0) {
    let cur
    while ((cur = forcedListInFlight.get(key)) && cur.seq < afterActionSeq) {
      await cur.promise.catch(() => {})
    }
  }
  const holdScope = ctx.kind === 'github' && (id.startsWith('github:search:') || id.startsWith('github:cli:')) ? 'search' : 'host'
  const hold = budget.activeHold(ctx.host, holdScope)
  if (hold) {
    const entry = cache.get(key)
    if (entry !== null) {
      return { value: entry.value, at: entry.at, failed: entry.failed, fromCache: true, refresh: null, key }
    }
    throw new HoldError(ctx.host, hold.until, hold.scope)
  }
  const denied = listDeniedErrors.get(key)
  if (denied) {
    if (!force && now() - denied.at < effMaxAge) {
      throw Object.assign(new GitError(denied.message), { status: 403, cachedDenied: true })
    }
    listDeniedErrors.delete(key)
  }
  const hadCached = cache.get(key) !== null
  const readStartBlockCount = loginBlockCounter(ctx)
  let fetchErr = null
  const runFetch = async () => {
    if (cacheClearGen !== startClearGen) throw clearedError()
    const attemptStart = now()
    const fetchStartBlockCount = loginBlockCounter(ctx)
    listAttemptStartedAt.set(key, attemptStart)
    try {
      const val = await fetch()
      if (cacheClearGen !== startClearGen) throw clearedError()
      if (hostBlocked(ctx) || loginBlockCounter(ctx) !== fetchStartBlockCount) {
        const blk = getBlockedInfo(ctx)
        throw Object.assign(new GitError(blk?.message || `Sign-in error for ${ctx.host} (HTTP 401)`), { status: 401, blockMoved: true })
      }
      if (ctx.via === 'cli' && !(await cliIdentityStillMatches(ctx))) {
        throw Object.assign(new GitError(`command-line account changed for ${ctx.host}`), { cliAccountSwitched: true })
      }
      if (cacheClearGen !== startClearGen) throw clearedError()
      if (hostBlocked(ctx) || loginBlockCounter(ctx) !== fetchStartBlockCount) {
        const blk = getBlockedInfo(ctx)
        throw Object.assign(new GitError(blk?.message || `Sign-in error for ${ctx.host} (HTTP 401)`), { status: 401, blockMoved: true })
      }
      listDeniedErrors.delete(key)
      listColdErrors.delete(key)
      refreshedKeysSinceStart.add(key)
      return val
    } catch (e) {
      fetchErr = e
      if (e?.cacheCleared) throw e
      // A GitHub rate-limit 403 must keep the cached copy (never hit cache.mjs's 403 throw path)
      if (isLimitError(e) && e?.status === 403) {
        throw Object.assign(new GitError(e.message), { resetAt: e.resetAt, isLimit: true, httpStatus: 403 })
      }
      throw e
    }
  }
  const dueFn = fromPoll
    ? (entry) => {
        const t = now()
        const started = listAttemptStartedAt.get(key)
        const ref = typeof started === 'number' ? started : entry.at > t ? entry.triedAt : Math.max(entry.at, entry.triedAt)
        if (ref > t) return true
        return t - ref >= Math.max(1, interval - pollJitter)
      }
    : undefined
  const changeState = { posted: false }
  const onChange = () => {
    if (cacheClearGen !== startClearGen) return
    changeState.posted = true
    inboxChanged(ctx)
  }
  const onError = (k, err) => {
    if (cacheClearGen !== startClearGen) return
    if (err?.status === 401) {
      if (!err?.blockMoved) blockHost(ctx, err.message)
    } else if (err?.status === 403 && !isLimitError(err)) {
      cache?.delete(k)
      listColdErrors.delete(k)
      listDeniedErrors.set(k, { at: listAttemptStartedAt.get(k) ?? now(), message: err.message, status: 403 })
      inboxChanged(ctx)
    }
  }
  const coldErr = !hadCached ? listColdErrors.get(key) : null
  if (coldErr) {
    if (!force && now() - coldErr.at < effMaxAge) {
      throw Object.assign(new GitError(coldErr.message), { status: coldErr.status, cachedColdFailed: true })
    }
    if (!force) {
      let bgP = coldRefreshInFlight.get(key)
      if (!bgP) {
        bgP = cache
          .read(key, () => budget.background(runFetch), { maxAge: interval, due: dueFn, force: false, onChange, onError })
          .catch((e) => {
            if (!stopped && !e?.cacheCleared && cacheClearGen === startClearGen && !e?.cliAccountSwitched && !(e instanceof HoldError) && !(e instanceof BudgetError) && !isLimitError(e) && e?.status !== 401 && !(e?.status === 403 && !isLimitError(e))) {
              listColdErrors.set(key, { at: listAttemptStartedAt.get(key) ?? now(), message: e.message, status: e.status })
            }
          })
          .finally(() => {
            if (coldRefreshInFlight.get(key) === bgP) coldRefreshInFlight.delete(key)
          })
        coldRefreshInFlight.set(key, bgP)
      }
      throw Object.assign(new GitError(coldErr.message), { status: coldErr.status, cachedColdFailed: true, refresh: bgP })
    }
    listColdErrors.delete(key)
  }
  const wrappedFetch = hadCached && !force ? () => budget.background(runFetch) : runFetch
  const readP = cache.read(key, wrappedFetch, { maxAge: interval, due: dueFn, force, onChange, onError })
  let forcedEntry = null
  if (force && !forcedListInFlight.has(key)) {
    forcedEntry = { seq: ++forceFetchSeq, promise: readP.catch(() => {}) }
    forcedListInFlight.set(key, forcedEntry)
  }
  try {
    const res = await readP
    if (fetchErr?.cacheCleared || cacheClearGen !== startClearGen) throw fetchErr?.cacheCleared ? fetchErr : clearedError()
    if (fetchErr?.cliAccountSwitched) throw fetchErr
    if (hostBlocked(ctx) || loginBlockCounter(ctx) !== readStartBlockCount) {
      const blk = getBlockedInfo(ctx)
      throw Object.assign(new GitError(blk?.message || `Sign-in error for ${ctx.host} (HTTP 401)`), { status: 401, blockMoved: true })
    }
    if (fetchErr && res.fromCache) return { ...res, key, changeState, error: fetchErr }
    return { ...res, key, changeState }
  } catch (e) {
    const actualErr = fetchErr && isLimitError(fetchErr) && e?.httpStatus === 403 ? fetchErr : e
    if (!hadCached && !stopped && !actualErr?.cacheCleared && cacheClearGen === startClearGen && !actualErr?.cliAccountSwitched && !(actualErr instanceof HoldError) && !(actualErr instanceof BudgetError) && !isLimitError(actualErr) && actualErr?.status !== 401 && !(actualErr?.status === 403 && !isLimitError(actualErr))) {
      listColdErrors.set(key, { at: listAttemptStartedAt.get(key) ?? now(), message: actualErr.message, status: actualErr.status })
    }
    throw actualErr
  } finally {
    if (forcedEntry && forcedListInFlight.get(key) === forcedEntry) forcedListInFlight.delete(key)
  }
}

function isHostPossiblyBlocked(exec, host) {
  const sh = serviceHost(host)
  if (blockedHostLogins.size) {
    const pfx = `${sh}|`
    for (const k of blockedHostLogins.keys()) if (k.startsWith(pfx)) return true
  }
  if (!blockedLogins.size) return false
  const head = JSON.stringify([exec, sh]).slice(0, -1) + ','
  for (const k of blockedLogins.keys()) if (k.startsWith(head)) return true
  return false
}

let ready = Promise.resolve()
let stopped = false
const activeTimers = new Set()
const activePolls = new Set()
const stopHooks = new Set()

function trackTimeout(fn, ms) {
  if (stopped) return null
  let id
  id = setTimeout(() => {
    activeTimers.delete(id)
    if (!stopped) fn()
  }, ms)
  activeTimers.add(id)
  return id
}

function trackInterval(fn, ms) {
  if (stopped) return null
  const id = setInterval(() => {
    if (!stopped) fn()
  }, ms)
  activeTimers.add(id)
  return id
}

function untrackTimer(id) {
  if (!id) return
  clearTimeout(id)
  clearInterval(id)
  activeTimers.delete(id)
}

function trackPoll(p) {
  const safe = Promise.resolve(p).catch(() => {})
  activePolls.add(safe)
  safe.finally(() => activePolls.delete(safe))
  return p
}

export const _test = Object.freeze({
  get ready() {
    return ready
  },
  get cache() {
    return cache
  },
  get budget() {
    return budget
  },
  async stop() {
    stopped = true
    for (const id of activeTimers) {
      clearTimeout(id)
      clearInterval(id)
    }
    activeTimers.clear()
    await Promise.allSettled([...activePolls])
    await Promise.allSettled([...pendingMetaWrites])
    for (const fn of [...stopHooks]) {
      try {
        await fn()
      } catch {}
    }
    stopHooks.clear()
  },
  onStop(fn) {
    if (typeof fn === 'function') stopHooks.add(fn)
  },
  setNow(fn) {
    nowFn = typeof fn === 'function' ? fn : () => Date.now()
  },
  now,
  whoFor,
  ctxFor,
  hostBlocked,
  cacheOff,
  onHost,
  forgeApi,
  forgeCli,
  reviewsListSettled,
  pipesSettled: () => Promise.allSettled([...pipeRefreshes]),
  get activeTimerCount() {
    return activeTimers.size
  },
  get pipeWatchAttempts() {
    return pipeWatchAttempts
  },
  pipeWatchState(repo) {
    for (const w of pipeWatches.values()) {
      if (w.repo === repo || w.locator === repo) {
        return {
          hasRunning: w.hasRunning,
          nextAt: w.nextAt,
          wakeAt: w.wakeAt ?? w.nextAt,
          surfaces: w.surfaces.size,
          timerArmed: Boolean(w.timer),
          inFlight: w.inFlight
        }
      }
    }
    return null
  },
  tick: () => tickReviews(),
  tickWatch: () => tickPipeWatches()
})

export default function activate(orca) {
  stopped = false
  for (const id of activeTimers) {
    clearTimeout(id)
    clearInterval(id)
  }
  activeTimers.clear()
  ready = Promise.resolve()
  // Orca accepts only plain JSON answers: a field left undefined (or NaN) made it refuse the whole reply
  // ("answered with a non-JSON value"). Every handler's answer is made plain JSON on the way out.
  const handle = orca.panels.handle.bind(orca.panels)
  const MAX_ANSWER = 960 * 1024
  const MAX_TOTAL = 48 * 1024 * 1024
  // Oversized answers wait here for the panel to fetch their remaining parts (answer.part)
  const parts = new Map() // id -> { chunks, at }
  let partSeq = 0
  const chunkAnswer = (text) => {
    const now = Date.now()
    for (const [k, v] of parts) if (now - v.at > 120_000) parts.delete(k)
    const chunks = []
    // each part must stay under the limit once JSON-encoded as a string (escapes, multi-byte characters)
    for (let i = 0, n = 300_000; i < text.length; ) {
      const piece = text.slice(i, i + n)
      if (Buffer.byteLength(JSON.stringify(piece)) > MAX_ANSWER - 1024 && n > 1024) {
        n = n >> 1
        continue
      }
      chunks.push(piece)
      i += piece.length
    }
    const id = `${now.toString(36)}.${++partSeq}`
    parts.set(id, { chunks, at: now })
    return { __parts: { id, count: chunks.length }, part: chunks[0] }
  }
  const tooLarge = (name, raw, text) => {
    const mb = (Buffer.byteLength(text) / 1048576).toFixed(1)
    const op = name === 'git' ? raw?.op : name
    if (op === 'refs') return `The repository has too many branches and tags to show (${mb} MB)`
    if (op === 'status') return `The answer was too large to show (${mb} MB). If the repository has many new files, add their folder (build output, node_modules…) to .gitignore.`
    return `The answer was too large to show (${mb} MB)`
  }
  handle('answer.part', ({ id, index } = {}) => {
    const p = parts.get(id)
    if (!p || !Number.isInteger(index) || index < 1 || index >= p.chunks.length) throw new GitError('That answer is no longer available; refresh')
    p.at = Date.now()
    const part = p.chunks[index]
    if (index === p.chunks.length - 1) parts.delete(id)
    return { part }
  })
  orca = {
    ...orca,
    panels: {
      ...orca.panels,
      handle: (name, fn) =>
        handle(name, async (raw) => {
          await ready
          // a request about repositories on several machines (Repo Overview) runs each one where it is
          const { host, input } = MANY_HOSTS.has(name) ? { host: null, input: raw } : unwrapRequest(raw)
          const r = await onHost(host, () => fn(input))
          if (r === undefined) return null
          const text = JSON.stringify(r)
          // Orca refuses answers over 1 MiB (counted in UTF-8 bytes) and the whole page breaks. A big but
          // valid answer (refs of a repository with ~20k tags) goes over in parts the panel joins again;
          // only an answer beyond MAX_TOTAL is refused, with a message that says what made it big.
          if (Buffer.byteLength(text) <= MAX_ANSWER) return JSON.parse(text)
          if (Buffer.byteLength(text) > MAX_TOTAL) throw new GitError(tooLarge(name, raw, text))
          return chunkAnswer(text)
        })
    }
  }
  ORCA = orca
  cache?.close()
  cache = null
  cacheSalt = null
  saltP = null
  viaHints.clear()
  kindHints.clear()
  viaRefreshInFlight.clear()
  blockedLogins.clear()
  blockedHostLogins.clear()
  notifiedBlockedInbox.clear()
  loginBlockCount.clear()
  blockEpoch = 0
  blockNotifGen = 0
  knownLoginExecs.clear()
  accountIds.clear()
  accountRunId = newSalt().slice(0, 16)
  nextAccountId = 0
  listDeniedErrors.clear()
  listColdErrors.clear()
  coldRefreshInFlight.clear()
  forcedListInFlight.clear()
  listAttemptStartedAt.clear()
  refreshedKeysSinceStart.clear()
  permInFlight.clear()
  extrasRefreshInFlight.clear()
  lastRepoByHost.clear()
  inboxExecsByHost.clear()
  bbReqCount.clear()
  bbLastPerCycle.clear()
  ghLogin.clear()
  bbMe.clear()
  pipeRecentRepos.clear()
  pipeHeldHosts.clear()
  notifiedBlockedPipes.clear()
  forcedPipesInFlight.clear()
  activePipeJob.clear()
  latestPipeFetchSeq.clear()
  pipeFetchSeq = 0
  pipeRefreshes.clear()
  pipeChangeCallbacks.clear()
  pipeErrorCallbacks.clear()
  pipeActionSeqByProj.clear()
  pipePendingDeletes.clear()
  pipeActionSeq = 0
  commitTitleInFlight.clear()
  for (const w of pipeWatches.values()) stopWatchTimer(w)
  pipeWatches.clear()
  pipeRepoMeta.clear()
  pipeWatchAttempts = 0
  cacheClearGen = 0
  const onHoldChange = (host) => {
    if (stopped) return
    const execs = new Set([LOCAL_EXEC, execKey()])
    if (host) {
      const sh = serviceHost(host)
      const seen = inboxExecsByHost.get(sh)
      if (seen) for (const ex of seen) execs.add(ex)
      const suffix = `|${sh}`
      for (const k of viaHints.keys()) if (k.endsWith(suffix)) execs.add(k.slice(0, -suffix.length))
      for (const k of lastRepoByHost.keys()) if (k.endsWith(suffix)) execs.add(k.slice(0, -suffix.length))
      const prefix = `${sh}|`
      for (const [lk, set] of knownLoginExecs) {
        if (lk.startsWith(prefix)) for (const ex of set) execs.add(ex)
      }
    }
    for (const ex of execs) inboxChanged({ exec: ex })
    pipesHoldChanged(host)
  }
  budget = createBudget({ now, storageGet, storageSet, log: (m) => orca.log(m), onHoldChange })
  const openCacheP = openCache({ dir: cacheDir(), log: (m) => orca.log(m), now }).then((c) => {
    if (stopped) {
      c.close()
      return
    }
    cache = c
  })
  _test.onStop(async () => {
    await budget.stop()
    await openCacheP.catch(() => {})
    cache?.close()
    cache = null
  })
  const MAX_NOTIFY_ITEMS = 300
  const MAX_NOTIFY_BYTES = 200 * 1024
  const NOTIFY_HOST_REWRITE_EVERY = 3600_000
  let initialStoredNotifyAt = null
  let hasStoredHostMap = false
  const initialStoredHostAt = new Map() // serviceHost -> last observed ms loaded at start
  const hostObservedAt = new Map() // serviceHost -> latest observed ms
  const lastWrittenHostAt = new Map() // serviceHost -> ms last saved to storage
  let startedFromStoredNotify = false
  let lastSavedNotifySig = null
  const hostComparedAfterStart = new Set()
  const lastComparedOrder = new Map() // serviceHost -> highest observation order already compared
  const notifySig = (itemsObj) =>
    JSON.stringify(
      Object.keys(itemsObj)
        .sort()
        .map((u) => {
          const e = itemsObj[u]
          return [u, e.state, e.ci, !!e.mine, !!e.asked]
        })
    )
  const notifyEvictionOrder = (a, b) => {
    const pa = a.asked || a.mine ? 1 : 0
    const pb = b.asked || b.mine ? 1 : 0
    if (pa !== pb) return pa - pb // non-notifying dropped before asked/mine
    const ua = typeof a.updated === 'number' && Number.isFinite(a.updated) ? a.updated : 0
    const ub = typeof b.updated === 'number' && Number.isFinite(b.updated) ? b.updated : 0
    if (ua !== ub) return ua - ub // older item update time dropped before newer
    return a.seen - b.seen // older seen time dropped before newer
  }
  function packNotifyState(at, stateMap, waitingMap, hostsMap) {
    const entries = [...stateMap.entries()].map(([url, v]) => ({
      url,
      state: v.state || 'open',
      ci: v.ci ?? null,
      mine: !!v.mine,
      asked: waitingMap ? waitingMap.has(url) : !!v.asked,
      seen: typeof v.seen === 'number' && Number.isFinite(v.seen) ? v.seen : at,
      updated: typeof v.updated === 'number' && Number.isFinite(v.updated) ? v.updated : 0
    }))
    if (entries.length > MAX_NOTIFY_ITEMS) {
      entries.sort(notifyEvictionOrder)
      entries.splice(0, entries.length - MAX_NOTIFY_ITEMS)
    }
    const hosts = hostsMap ? Object.fromEntries(hostsMap) : {}
    const build = (list) => {
      const obj = {}
      for (const e of list) obj[e.url] = { state: e.state, ci: e.ci, mine: e.mine, asked: e.asked, seen: e.seen, updated: e.updated }
      return { at, hosts, items: obj }
    }
    let payload = build(entries)
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') >= MAX_NOTIFY_BYTES) {
      entries.sort(notifyEvictionOrder)
      while (entries.length > 0 && Buffer.byteLength(JSON.stringify(payload), 'utf8') >= MAX_NOTIFY_BYTES) {
        entries.shift()
        payload = build(entries)
      }
    }
    return payload
  }
  async function loadNotifyState() {
    if (cacheOff()) return
    const raw = await storageGet('notify.state').catch(() => null)
    if (stopped || !raw || typeof raw !== 'object' || Array.isArray(raw)) return
    if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return
    if (!raw.items || typeof raw.items !== 'object' || Array.isArray(raw.items)) return
    initialStoredNotifyAt = raw.at
    startedFromStoredNotify = true
    if (raw.hosts && typeof raw.hosts === 'object' && !Array.isArray(raw.hosts)) {
      hasStoredHostMap = true
      for (const [sh, ts] of Object.entries(raw.hosts)) {
        if (typeof ts === 'number' && Number.isFinite(ts)) {
          initialStoredHostAt.set(sh, ts)
          hostObservedAt.set(sh, ts)
          lastWrittenHostAt.set(sh, ts)
        }
      }
    }
    knownReviews = new Map()
    knownStates = new Map()
    const cleanItems = {}
    for (const [url, v] of Object.entries(raw.items)) {
      if (!v || typeof v !== 'object') continue
      const seen = typeof v.seen === 'number' && Number.isFinite(v.seen) ? v.seen : raw.at
      const updated = typeof v.updated === 'number' && Number.isFinite(v.updated) ? v.updated : 0
      const entry = { state: v.state || 'open', ci: v.ci ?? null, mine: !!v.mine, asked: !!v.asked, seen, updated }
      knownStates.set(url, entry)
      if (entry.asked) knownReviews.set(url, seen)
      cleanItems[url] = entry
    }
    lastSavedNotifySig = notifySig(cleanItems)
  }
  ready = Promise.all([budget.load(), openCacheP, loadViaHints(), loadNotifyState()]).then(() => undefined)
  orca.panels.handle('git', async (input) => {
    const { op, repo } = input || {}
    const args = input?.args || {}
    const fn = ops[op]
    if (!fn) throw Object.assign(new Error(`unknown operation: ${op}`), { code: 'invalid_params' })
    const scopeGlobal = args.scope === 'global'
    if (!repo && !(NO_REPO_OK.has(op) && (scopeGlobal || op === 'init' || op === 'clone')))
      throw new GitError('no repository selected')
    if (args.fresh) shortMemo.clear() // an explicit Refresh: nothing from the short cache
    if (READ_ONLY_OPS.has(op)) return fn(repo, args)
    // Anything that may change the repository: drop the shared short-lived answers before and after.
    shortMemo.clear()
    try {
      return await fn(repo, args)
    } finally {
      shortMemo.clear()
    }
  })

  // Find the repository for the focused Orca workspace, plus every local workspace for the picker.
  // The repository the status bar last showed: what the person sees when they press it, used when
  // the focused workspace cannot be told apart at that moment (no terminal yet, same name and branch).
  let lastRepo = null
  async function resolveFocused() {
    const workspaces = await listWorkspaces(orca)
    let focused = null
    let ctx = null
    try {
      ctx = await orca.host.call('workspace.readContext', {})
    } catch {}
    if (ctx) {
      // Best: a terminal of the focused workspace tells us its exact worktree path.
      if (ctx.terminals?.length) {
        const map = await terminalWorktrees()
        focused = ctx.terminals.map((t) => map[t.id]).find(Boolean) || null
      }
      // A paired server's workspace has no terminal Orca lists here: its id names it.
      if (!focused && ctx.workspaceId) focused = workspaces.find((w) => w.id === ctx.workspaceId)?.path || null
      // Otherwise match by name and branch, but only when that is unambiguous.
      if (!focused) {
        const hits = workspaces.filter((w) => w.name === ctx.displayName && w.branch === ctx.branch)
        if (hits.length === 1) focused = hits[0].path
      }
    }
    if (focused) lastRepo = focused
    return { focused, workspaces }
  }
  orca.panels.handle('repo.resolve', () => resolveFocused())

  // servers: list, add, change, remove, and the repositories found on them
  orca.panels.handle('servers.repos', ({ refresh } = {}) => serverRepos({ refresh: !!refresh, wait: refresh ? 20_000 : 1500 }))
  orca.panels.handle('servers.list', () => serverList())
  orca.panels.handle('servers.add', (input = {}) => serverAdd(input))
  orca.panels.handle('servers.update', async ({ id, roots, hidden } = {}) => {
    await serverUpdate(req(id, 'server'), { roots, hidden })
    return serverList()
  })
  orca.panels.handle('servers.remove', async ({ id } = {}) => {
    if ((await sshTargets()).some((t) => t.id === id)) throw new GitError("This server comes from Orca's SSH hosts: remove it in Orca's settings, or hide it here")
    await serverUpdate(req(id, 'server'), { remove: true })
    return serverList()
  })
  orca.panels.handle('servers.sshAliases', () => sshAliasChoices())

  // Status bar: "⎇ branch ↑1 ↓2 • 3" for the focused worktree; pressing it opens Git Control in a tab.
  orca.commands.register('openGraph', async () => {
    const repo = (await resolveFocused().catch(() => ({}))).focused || lastRepo
    if (!repo) return 'No Git repository for the focused workspace'
    await openTabRetry(repo)
    return 'Opened Git Control'
  })
  // Opening the tab goes through Orca's CLI, which can miss once while Orca is busy: try again.
  async function openTabRetry(repo) {
    try {
      return await inRepo(repo, (p) => openGraphTab(p))
    } catch (e) {
      orca.log(`Git Control tab did not open (${e.message}); trying again`)
      await new Promise((res) => setTimeout(res, 400))
      return inRepo(repo, (p) => openGraphTab(p))
    }
  }
  let lastBar = ''
  let barBusy = false // a slow git must not pile up overlapping polls
  async function updateStatusBar() {
    if (barBusy || !orca.host.has('statusBar.update')) return false
    barBusy = true
    try {
      return await updateStatusBarOnce()
    } finally {
      barBusy = false
    }
  }
  // The Git item never disappears: when the focused worktree cannot be told (no terminal yet, two
  // workspaces with the same name) it reads just "Git"; when git is busy or slow (another tool holds
  // the index) the last good text stays. Orca can drop items (window reload), so it is re-sent each minute.
  let lastGood = null // { repo, item }
  let lastSent = 0
  async function updateStatusBarOnce() {
    const plain = { id: 'branch', text: 'Git', tone: 'neutral', tooltip: 'Open Git Control', visible: true }
    let item = plain
    let focused = null
    try {
      focused = (await resolveFocused()).focused
    } catch {}
    if (focused) {
      try {
        const st = await inRepo(focused, (p) => status(p, { untracked: 'normal' })) // a count is enough: no walk into new folders
        const parts = [st.branch || `detached ${(st.oid || '').slice(0, 7)}`]
        if (st.ahead) parts.push(`↑${st.ahead}`)
        if (st.behind) parts.push(`↓${st.behind}`)
        if (st.files.length) parts.push(`• ${st.files.length}`)
        const conflicts = st.files.some((f) => f.conflict)
        item = {
          ...plain,
          text: parts.join(' '),
          tone: conflicts || st.state ? 'warning' : 'neutral',
          tooltip: `${path.posix.basename(String(st.toplevel).replace(/\\/g, '/'))}${st.state ? ` · ${st.state} in progress` : ''}
Click to open Git Control`
        }
        lastGood = { repo: focused, item }
      } catch {
        if (lastGood?.repo === focused) item = lastGood.item
      }
    }
    const key = JSON.stringify(item)
    if (key === lastBar && Date.now() - lastSent < 60_000) return false
    const changed = key !== lastBar
    lastBar = key
    lastSent = Date.now()
    try {
      await orca.host.call('statusBar.update', item)
    } catch {}
    return changed
  }
  // Poll every 4 s while things change; slow down to 15 s while nothing does.
  let barDelay = 4000
  let barTimer = null
  const scheduleBar = () => {
    untrackTimer(barTimer)
    if (stopped) return
    barTimer = trackTimeout(async () => {
      await ready
      if (stopped) return
      const changed = await trackPoll(updateStatusBar().catch(() => false))
      barDelay = changed ? 4000 : Math.min(15_000, Math.round(barDelay * 1.5))
      scheduleBar()
    }, barDelay)
  }
  trackPoll(ready.then(() => (stopped ? false : updateStatusBar().catch(() => false))))
  scheduleBar()

  // Orca keeps editor tabs per workspace, so the Git Control tab cannot follow the person from one
  // workspace to the next. Instead, each workspace they switch to gets its own Git Control tab:
  // - they were looking at Git Control when they switched: it opens and comes to the front;
  // - they were on anything else (a file, a terminal): it opens in the background once per Orca
  //   session, so their tab stays in front (closing it there is respected until Orca restarts).
  const keepOpen = async () => {
    try {
      return (await orca.host.call('settings.get', {})).settings.keepGraphOpen === true
    } catch {
      return false
    }
  }
  // Each Git Control tab reports when it is shown or hidden. Switching workspaces hides the old one a
  // moment before Orca reports the switch, so "was on Git Control" also covers a tab hidden just now.
  const SWITCH_WINDOW = 3000
  let graphShown = false
  let graphHiddenAt = 0
  orca.panels.handle('graph.visible', ({ visible } = {}) => {
    if (graphShown && !visible) graphHiddenAt = Date.now()
    graphShown = !!visible
    return { ok: true }
  })
  const graphOpenedIn = new Set()
  let lastFocused = null
  let opening = Promise.resolve()
  // Older Orca builds have no worker events; the rest of the plugin works without them.
  orca.events?.on?.('workspace.changed', () => {
    forgetFocusCaches() // a new focus: look it up again, and update the status bar now
    barDelay = 4000
    updateStatusBar()
    scheduleBar()
    // Read before awaiting anything: the new workspace's own tab may report itself shown meanwhile.
    const wasOnGraph = graphShown || Date.now() - graphHiddenAt < SWITCH_WINDOW
    opening = opening.then(async () => {
      if (!(await keepOpen())) return
      const { focused } = await resolveFocused()
      if (!focused) return
      const key = focused.replace(/\\/g, '/').toLowerCase()
      // The event also fires when terminals open or close; only a real switch counts.
      const switched = lastFocused !== null && lastFocused !== key
      lastFocused = key
      if (switched && wasOnGraph) {
        graphOpenedIn.add(key)
        graphHiddenAt = 0
        return inRepo(focused, (p) => openGraphTab(p, { focus: true })).catch((e) => orca.log(`Git Control tab not focused: ${e.message}`))
      }
      // Not on Git Control: leave the new project alone.
    })
    return opening
  })

  const agentSetting = async () => {
    try {
      return (await orca.host.call('settings.get', {})).settings.aiAgent || 'claude'
    } catch {
      return 'claude'
    }
  }
  orca.panels.handle('ai.commitMessage', async ({ repo, agent, instructions, scope } = {}) =>
    aiCommitMessage(req(repo, 'repo'), AI[agent] ? agent : await agentSetting(), { instructions, scope })
  )
  // The panel's language, chosen in Git Control itself (the globe at the top right) and kept in the plugin's own storage
  orca.panels.handle('ui.language', async (input) => {
    const lang = input?.lang
    if (typeof lang === 'string' && /^[a-zA-Z-]{2,10}$/.test(lang)) await storageSet('ui.lang', lang).catch(() => {})
    return { lang: (await storageGet('ui.lang')) || null }
  })
  orca.panels.handle('ai.settings', async (input) => {
    const agent = input?.agent
    if (agent && AI[agent]) await orca.host.call('settings.set', { key: 'aiAgent', value: agent }).catch(() => {})
    const available = {}
    await Promise.all(
      Object.entries(AI).map(async ([k, v]) => {
        const r = await runProc(v.bin, ['--version'], { timeout: 8000, shell: v.shell })
        available[k] = r.code === 0
      })
    )
    return { agent: await agentSetting(), agents: Object.entries(AI).map(([id, v]) => ({ id, name: v.name, available: available[id] })) }
  })
  orca.panels.handle('ai.explain', async (input = {}) => aiExplain(input, AI[input.agent] ? input.agent : await agentSetting()))
  orca.panels.handle('ai.resolveFile', async ({ repo, file, agent } = {}) => aiResolveFile(req(repo, 'repo'), req(file, 'file'), AI[agent] ? agent : await agentSetting()))
  orca.panels.handle('ai.resolve', async ({ repo } = {}) => aiResolve(orca, req(repo, 'repo'), await agentSetting()))
  orca.panels.handle('repo.ignoreGraphFiles', async ({ repo } = {}) => ignoreGraphFiles(req(repo, 'repo')).then(() => ({ ok: true })))
  orca.panels.handle('mr.info', async ({ repo, target, source, defaultTarget } = {}) => {
    shortMemo.delete(hostKey('head|' + repo)) // the dialog opens right after a checkout
    return mrInfo(req(repo, 'repo'), target, source, { defaultTarget: !!defaultTarget })
  })
  orca.panels.handle('mr.branch', ({ repo } = {}) => mrBranch(req(repo, 'repo')))
  orca.panels.handle('mr.create', async (input = {}) => {
    shortMemo.clear()
    return mrCreate(req(input.repo, 'repo'), input)
  })
  orca.panels.handle('mr.people', async ({ repo, query } = {}) => mrPeople(req(repo, 'repo'), { query }))
  orca.panels.handle('mr.setup', async ({ repo, step } = {}) => mrSetup(orca, req(repo, 'repo'), { step }))
  orca.panels.handle('reviews.list', ({ repo, fresh } = {}) => reviewsList(orca, repo, { fresh }))
  // Show more under All: the next page of merged ones only
  orca.panels.handle('reviews.moreMerged', ({ repo, page, background } = {}) => {
    const run = () => reviewsList(orca, repo, { page, mergedOnly: true })
    return background ? budget.background(run) : run()
  })
  orca.panels.handle('ai.review', async (input = {}) => aiReview(input, AI[input.agent] ? input.agent : await agentSetting()))
  orca.panels.handle('ai.reviewLocal', async (input = {}) => aiReviewLocal(req(input.repo, 'repo'), input, AI[input.agent] ? input.agent : await agentSetting()))
  orca.panels.handle('reviews.act', (input = {}) => reviewAct(input))
  orca.panels.handle('reviews.detail', (input = {}) => reviewDetail(input))
  orca.panels.handle('reviews.queue', ({ items = [], approve = true } = {}) => queueMerges(items, { approve }))
  orca.panels.handle('reviews.queueState', () => mergeQueueState())
  orca.panels.handle('reviews.setup', async ({ host, step } = {}) => {
    // same terminal setup as the merge request dialog, for a host instead of a repository
    setupCommand(step, host) // validates before looking up workspaces
    return runSetup(orca, (await listWorkspaces(orca)).find((w) => !w.host), step, host, 'Review inbox setup')
  })
  orca.panels.handle('ai.mrDescription', async (input = {}) => aiMrDescription(req(input.repo, 'repo'), input, AI[input.agent] ? input.agent : await agentSetting()))
  orca.panels.handle('reviews.diff', async (input = {}) => {
    const m = await reviewMaterial(input)
    return { diff: m.diff.length > 1_500_000 ? m.diff.slice(0, 1_500_000) : m.diff, title: m.title }
  })
  orca.panels.handle('reviews.lineComment', async (input = {}) => reviewLineComment(input.item || {}, input))
  orca.panels.handle('ui.pending', () => {
    const p = pendingUi
    pendingUi = null
    return p
  })

  // Reviews in the status bar, and a desktop notification when a new request arrives.
  let pendingUi = null
  // url → when it was last seen. Kept across polls, not replaced: a search that fails for a while (GitHub's
  // search rate limit, a host that is down) drops its merge requests from one poll's list, and they must not
  // notify again as new when it answers again. Forgotten a day after they were last seen.
  let knownReviews = null
  let knownStates = null // url → { state, ci, seen } (for "new", "pipeline passed", "merged")
  const FORGET_AFTER = 24 * 3600_000
  // Settings › Merge and pull request notifications: off, involved (the default: asked of me, assigned, mine)
  // or all (also every new one in a repository open in Orca, whoever opened it)
  const notifySetting = async () => {
    try {
      const v = (await orca.host.call('settings.get', {})).settings.notifyPullRequests
      return ['off', 'involved', 'all'].includes(v) ? v : 'involved'
    } catch {
      return 'involved'
    }
  }
  async function paintReviewsBar({ items, providers }) {
    if (!orca.host.has('statusBar.update')) return
    if (!providers.some((p) => p.signedIn)) {
      await orca.host.call('statusBar.update', { id: 'reviews', visible: false }).catch(() => {})
      return
    }
    // waiting for me: asked of me or assigned, not mine, not approved by me yet (as the panel counts it)
    const waiting = items.filter((i) => i.state === 'open' && (i.roles.includes('review') || i.roles.includes('assigned')) && !(i.me && i.author === i.me) && !i.roles.includes('mine') && !i.myApproved)
    const openNow = items.filter((i) => i.state === 'open') // everything the Open tab lists (Everyone)
    const line = (i) => `${i.repo.split('/').pop()} ${i.provider === 'github' ? '#' : '!'}${i.number}: ${i.title}`
    await orca.host.call('statusBar.update', {
      id: 'reviews',
      // always there once signed in: how many are open (the Open tab's count), and how many of them
      // wait for you when some do; a click opens MR / PR
      visible: true,
      text: `MR/PR ${openNow.length}${waiting.length ? ` · ${waiting.length} for you` : ''}`,
      tone: waiting.length ? 'accent' : 'neutral',
      // Orca takes at most 256 characters here: the lines that fit, then how many more
      tooltip: barTip([...(waiting.length ? [`${waiting.length} waiting for you:`, ...waiting.map(line)] : ['Nothing waits for you']), `${openNow.length} open:`, ...openNow.filter((i) => !waiting.includes(i)).map(line)], 'Click to open MR / PR')
    }).catch((e) => {
      orca.log(`status bar: ${e.message}`)
      // Orca refuses while it (re)starts the plugin: try again in a few seconds, not at the next poll
      if (/consent|not enabled/i.test(e.message) && !stopped) trackTimeout(() => budget.background(pollReviews).catch(() => {}), 10_000)
    })
  }
  async function notifyReviews(answer) {
    if (stopped) return
    const { items, providers } = answer
    if (!providers.some((p) => p.signedIn)) return
    const rawRefreshedHosts = answerRefreshedHosts.get(answer) || new Set()
    const hostOrders = answerHostOrder.get(answer)
    const refreshedHosts = new Set()
    for (const sh of rawRefreshedHosts) {
      const ord = hostOrders?.get(sh)
      const prevOrd = lastComparedOrder.get(sh) || 0
      if (typeof ord === 'number' && ord < prevOrd) continue
      refreshedHosts.add(sh)
    }
    if (!refreshedHosts.size) return
    const readyItems = items.filter((i) => refreshedHosts.has(serviceHost(i.host)))
    const waiting = readyItems.filter((i) => i.state === 'open' && (i.roles.includes('review') || i.roles.includes('assigned')) && !(i.me && i.author === i.me) && !i.roles.includes('mine') && !i.myApproved)
    const urls = new Set(waiting.map((i) => i.url))
    // Notifications (desktop and Orca's phone app), all from this same list, no extra requests:
    // asked of me / assigned, a new MR in a repo open in Orca, a pipeline that just finished on one
    // that is mine or asked of me, and mine merged. The first poll only learns what is there.
    const ref = (i) => `${i.repo.split('/').pop()} ${i.provider === 'github' ? '#' : '!'}${i.number}`
    const mineOrMe = (i) => i.roles.includes('mine') || (i.me && i.author === i.me) || i.roles.includes('review') || i.roles.includes('assigned')
    const isMine = (i) => i.roles.includes('mine') || (i.me && i.author === i.me)
    const t = now()
    const cur = new Map(
      readyItems.map((i) => [
        i.url,
        {
          state: i.state,
          ci: i.ci || null,
          mine: !!isMine(i),
          asked: urls.has(i.url),
          seen: t,
          updated: Number.isFinite(i.updated) ? i.updated : 0
        }
      ])
    )
    const notify = await notifySetting()
    const storedAtForHost = (sh) => {
      if (initialStoredHostAt.has(sh)) return initialStoredHostAt.get(sh)
      return hasStoredHostMap ? null : initialStoredNotifyAt
    }
    const within24h = (eventMs, sh) => {
      if (typeof eventMs === 'number' && Number.isFinite(eventMs)) return t - eventMs <= FORGET_AFTER
      const storedAt = storedAtForHost(sh)
      return typeof storedAt === 'number' && t - storedAt <= FORGET_AFTER
    }
    if (knownReviews && knownStates && notify !== 'off' && orca.host.has('notifications.show')) {
      const out = []
      for (const i of waiting.filter((x) => !knownReviews.has(x.url))) {
        const sh = serviceHost(i.host)
        const firstPostStart = startedFromStoredNotify && !hostComparedAfterStart.has(sh)
        if (firstPostStart && !within24h(null, sh)) continue
        out.push({ title: i.roles.includes('review') ? 'Review requested' : 'Assigned to you', body: `${ref(i)}: ${i.title}` })
      }
      for (const i of readyItems) {
        const sh = serviceHost(i.host)
        const firstPostStart = startedFromStoredNotify && !hostComparedAfterStart.has(sh)
        const was = knownStates.get(i.url)
        const mine = isMine(i)
        // someone else's new one only with "all": a repository open in Orca may be an upstream project
        if (notify === 'all' && !was && i.state === 'open' && i.inOrca && !mine && !urls.has(i.url)) {
          if (!firstPostStart || within24h(null, sh)) out.push({ title: `New merge request · ${i.repo.split('/').pop()}`, body: `${ref(i)}: ${i.title} (${i.author})` })
        }
        if (was && ['running', 'pending'].includes(was.ci) && ['passed', 'failed'].includes(i.ci) && mineOrMe(i)) {
          if (!firstPostStart || within24h(i.ciFinishedAt, sh)) out.push({ title: i.ci === 'failed' ? 'Pipeline failed' : 'Pipeline passed', body: `${ref(i)}: ${i.title}` })
        }
        if (was?.state === 'open' && i.state === 'merged' && mine) {
          const mergedMs = typeof i.mergedAt === 'number' && Number.isFinite(i.mergedAt) ? i.mergedAt * 1000 : null
          if (!firstPostStart || within24h(mergedMs, sh)) out.push({ title: 'Merged', body: `${ref(i)}: ${i.title}` })
        }
      }
      for (const n of out.slice(0, 5)) await orca.host.call('notifications.show', n).catch(() => {})
    }
    for (const sh of refreshedHosts) {
      hostComparedAfterStart.add(sh)
      hostObservedAt.set(sh, t)
      const ord = hostOrders?.get(sh)
      if (typeof ord === 'number' && ord > (lastComparedOrder.get(sh) || 0)) {
        lastComparedOrder.set(sh, ord)
      }
    }
    // what this poll saw, on top of what earlier polls saw and this one did not (see FORGET_AFTER)
    const allSignedInRefreshed = providers.filter((p) => p.signedIn).every((p) => hostComparedAfterStart.has(serviceHost(p.host)))
    const keep = (m) => [...(m || [])].filter(([u, at]) => !cur.has(u) && (!allSignedInRefreshed || t - (at.seen ?? at) < FORGET_AFTER))
    knownReviews = new Map([...keep(knownReviews), ...waiting.map((i) => [i.url, t])])
    knownStates = new Map([...keep(knownStates), ...cur])
    if (!cacheOff() && orca.host.has('storage.set')) {
      const payload = packNotifyState(t, knownStates, knownReviews, hostObservedAt)
      const sig = notifySig(payload.items)
      const hostNeedsTouch = [...refreshedHosts].some((sh) => {
        const prevWritten = lastWrittenHostAt.get(sh)
        return typeof prevWritten !== 'number' || t - prevWritten >= NOTIFY_HOST_REWRITE_EVERY
      })
      if (sig !== lastSavedNotifySig || hostNeedsTouch) {
        const writeP = storageSet('notify.state', payload).then(
          () => {
            lastSavedNotifySig = sig
            for (const [sh, ts] of Object.entries(payload.hosts || {})) lastWrittenHostAt.set(sh, ts)
          },
          (e) => {
            orca.log(`notify state save failed: ${e?.message || e}`)
          }
        )
        await trackMetaWrite(writeP)
      }
    }
  }
  let notifyChain = Promise.resolve()
  function queueNotifyReviews(answer) {
    const next = notifyChain.then(() => notifyReviews(answer))
    notifyChain = next.catch(() => {})
    return next
  }
  const changedTimers = new Map() // exec -> timer id
  const forcePaintExecs = new Set() // exec -> always paint status bar even when cache.fromCache is false (e.g. 401 cleared all entries)
  inboxChanged = (ctx, { forcePaint = false } = {}) => {
    if (stopped) return
    const exec = ctx?.exec || execKey()
    if (forcePaint) forcePaintExecs.add(exec)
    if (changedTimers.has(exec)) return
    const remoteHost = execToHost(exec)
    const id = trackTimeout(async () => {
      changedTimers.delete(exec)
      const mustPaint = forcePaintExecs.delete(exec)
      if (stopped) return
      if (remoteHost !== null) {
        orca.panels.post?.('reviews.changed', { host: remoteHost })
        return
      }
      orca.panels.post?.('reviews.changed', {})
      if (!cacheOff() && orca.host.has('statusBar.update')) {
        await trackPoll(
          onHost(null, () =>
            reviewsListUncached(orca, undefined, { _composeOnly: true })
              .then((ans) => (mustPaint || ans.cache?.fromCache ? paintReviewsBar(ans) : undefined))
              .catch(() => {})
          )
        )
      }
    }, 100)
    if (id) changedTimers.set(exec, id)
  }
  let reviewsBusy = false
  let activePoll = null
  async function pollReviews({ force = false, waitBusy = false } = {}) {
    await ready
    if (stopped) return
    if (!force && !orca.host.has('statusBar.update')) return
    if (!force && reviewsBusy) {
      if (!waitBusy || !activePoll) return
      await activePoll
      if (stopped || reviewsBusy) return
    }
    if (!force) reviewsBusy = true
    const run = onHost(null, async () => {
      try {
        const { answer, settled } = await reviewsListSettled(orca, undefined, { fresh: force, _fromPoll: !force })
        await paintReviewsBar(answer)
        const finalAnswer = await settled
        if (finalAnswer !== answer) await paintReviewsBar(finalAnswer)
        await queueNotifyReviews(finalAnswer)
      } catch (e) {
        orca.log(`reviews poll: ${e.message}`)
      } finally {
        if (!force) {
          reviewsBusy = false
          if (activePoll === run) activePoll = null
        }
      }
    })
    if (!force) activePoll = run
    return trackPoll(run)
  }
  tickReviews = () => budget.background(() => pollReviews({ waitBusy: true }))
  // Right after ready: paint the status bar from the cached answer when there is one.
  if (!cacheOff() && orca.host.has('statusBar.update')) {
    trackPoll(
      ready.then(() =>
        onHost(null, async () => {
          if (stopped) return
          const cached = await reviewsListUncached(orca, undefined, { _composeOnly: true }).catch(() => null)
          if (!stopped && cached?.cache?.fromCache) await paintReviewsBar(cached)
        })
      )
    )
  }
  // every 3 minutes (tests: GITX_INBOX_INTERVAL or GITX_REVIEWS_POLL ms, starting at once)
  const pollEvery = baseInboxInterval()
  const fastPoll = !!(process.env.GITX_INBOX_INTERVAL || process.env.GITX_REVIEWS_POLL)
  trackTimeout(() => budget.background(pollReviews).catch(() => {}), fastPoll ? 50 : 15_000)
  trackInterval(() => budget.background(pollReviews).catch(() => {}), pollEvery)
  // the status bar's ↻ beside MR/PR: ask GitHub and GitLab now, not at the next poll
  orca.commands.register('checkReviews', async () => {
    // Orca's status bar has no spinning icon: a spinner drawn with characters while it checks
    const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
    let f = 0
    const spin = () => orca.host.has('statusBar.update') && orca.host.call('statusBar.update', { id: 'reviews-check', text: `${frames[f++ % frames.length]} Checking`, tooltip: 'Checking merge and pull requests…', tone: 'accent' }).catch(() => {})
    spin()
    const spinner = trackInterval(spin, 120)
    try {
      await pollReviews({ force: !cacheOff() })
    } finally {
      untrackTimer(spinner)
    }
    orca.host.has('statusBar.update') && (await orca.host.call('statusBar.update', { id: 'reviews-check', text: '', tooltip: `Checked at ${new Date().toLocaleTimeString()}. Click to check again`, tone: 'neutral' }).catch(() => {}))
    orca.panels.post?.('reviews.changed', {})
    return 'Checked merge and pull requests'
  })
  orca.commands.register('clearCache', async () => {
    await ready
    if (stopped) return 'Cleared cache'
    ++cacheClearGen
    cache?.clear()
    listDeniedErrors.clear()
    listColdErrors.clear()
    listAttemptStartedAt.clear()
    coldRefreshInFlight.clear()
    forcedListInFlight.clear()
    forcedPipesInFlight.clear()
    extrasRefreshInFlight.clear()
    permInFlight.clear()
    commitTitleInFlight.clear()
    knownLoginExecs.clear()
    for (const pm of pipeRepoMeta.values()) {
      pm.at = null
      pm.knownSurfaces?.clear()
    }
    orca.panels.post?.('cache.cleared', {})
    if (orca.host.has('statusBar.update')) {
      const heldHosts = new Set(budget.holds().filter((h) => h.scope === 'host').map((h) => h.host))
      if (!heldHosts.size) {
        await pollReviews({ force: true })
      } else {
        const { settled } = await onHost(null, () => reviewsListSettled(orca, undefined, { fresh: true }))
        const finalAnswer = await settled
        const allHeld = finalAnswer.providers?.length > 0 && finalAnswer.providers.every((p) => !p.signedIn || heldHosts.has(serviceHost(p.host)))
        if (!allHeld) {
          await paintReviewsBar(finalAnswer)
          await queueNotifyReviews(finalAnswer)
        }
      }
    }
    return 'Cleared cache'
  })
  orca.commands.register('openReviews', async () => {
    pendingUi = { tab: 'reviews' }
    orca.panels.post?.('ui.show', { tab: 'reviews' })
    const { focused } = await resolveFocused()
    if (focused || lastRepo) await openTabRetry(focused || lastRepo)
    return 'Opened Reviews'
  })
  // Several repositories open (or scanned): "⎇ 3 of 5 repos" in the status bar while some have
  // changes, commits to push or pull; a click opens Repos overview. Hidden with a single repo.
  let reposBusy = false
  async function pollRepos() {
    await ready
    if (reposBusy || !orca.host.has('statusBar.update')) return
    reposBusy = true
    const run = (async () => {
      try {
        let scan = ''
        try {
          scan = (await orca.host.call('settings.get', {})).settings.scanFolders || ''
        } catch {}
        // in the background: no ssh to the servers' found projects every two minutes
        const { repos } = await reposOverview(await listWorkspaces(orca).catch(() => []), scan, { servers: false })
        const ok = repos.filter((r) => !r.error)
        const busy = ok.filter((r) => r.changes || r.ahead || r.behind || r.conflicts || r.state)
        const bad = ok.some((r) => r.conflicts || r.state)
        const line = (r) => `${r.name} (${r.branch || 'detached'})${r.ahead ? ` ↑${r.ahead}` : ''}${r.behind ? ` ↓${r.behind}` : ''}${r.conflicts ? ` · ${r.conflicts} conflicts` : r.changes ? ` · ${r.changes} changed` : ''}`
        await orca.host.call('statusBar.update', {
          id: 'repos',
          // always there: a click opens Repo Overview; how many repos need you when some do
          visible: ok.length > 0,
          text: busy.length ? `Overview ${busy.length}/${ok.length}` : 'Overview',
          tone: bad ? 'warning' : busy.length ? 'accent' : 'neutral',
          tooltip: barTip(busy.length ? [`${busy.length} of ${ok.length} repos need you:`, ...busy.map(line)] : [`${ok.length} repos, every one clean and up to date`], 'Click to open Repo Overview')
        }).catch(() => {})
      } catch (e) {
        orca.log(`repos poll: ${e.message}`)
      } finally {
        reposBusy = false
      }
    })()
    return trackPoll(run)
  }
  trackTimeout(() => budget.background(pollRepos), 5_000)
  trackInterval(() => budget.background(pollRepos), 2 * 60_000)
  orca.commands.register('openRepos', async () => {
    pendingUi = { overview: true }
    orca.panels.post?.('ui.show', { overview: true })
    const { focused } = await resolveFocused().catch(() => ({}))
    if (focused || lastRepo) await openTabRetry(focused || lastRepo)
    return 'Opened Repos overview'
  })
  // open a repository file as an Orca editor tab (in its worktree)
  orca.panels.handle('file.open', async ({ repo, file } = {}) => {
    const p = await workPath(req(repo, 'repo'), req(file, 'file'))
    if (!(await fsx.exists(p))) throw new GitError('That file is not in the working tree (deleted or on another branch)')
    const { toplevel } = await paths(repo)
    await openInOrca(p, toplevel)
    return { opened: true }
  })
  orca.panels.handle('shell.open', async ({ url } = {}) => ({ opened: await openInBrowser(String(url || '')) }))
  orca.panels.handle('tab.open', async ({ repo } = {}) => openGraphTab(req(repo, 'repo')))
  orca.panels.handle('pipelines.watch', (a = {}) => pipelinesWatch(a.repo, a))

  // Repos overview: every local repository at once (Orca's workspaces, plus the sub-folders of the
  // folders in the "Scan folders" setting), each with its branch, ahead/behind and changes.
  orca.panels.handle('repos.overview', async () => {
    let scan = ''
    try {
      scan = (await orca.host.call('settings.get', {})).settings.scanFolders || ''
    } catch {}
    return reposOverview(await listWorkspaces(orca).catch(() => []), scan)
  })

  orca.panels.handle('repos.tagPatterns', ({ repos = [] } = {}) => tagPatterns(repos.map((r) => req(r, 'repo'))))
  orca.panels.handle('repos.tagPlan', (input = {}) => tagPlan({ ...input, repos: (input.repos || []).map((r) => req(r, 'repo')) }))
  orca.panels.handle('repos.tagApply', (input = {}) => tagApply(input))
  orca.panels.handle('repo.inside', ({ path: p } = {}) => reposInside(req(p, 'path')))
  orca.panels.handle('repos.setScan', async ({ folders = '' } = {}) => {
    const value = String(folders).split(/[;\n]/).map((x) => x.trim()).filter(Boolean).join('; ')
    await orca.host.call('settings.set', { key: 'scanFolders', value })
    return { folders: value }
  })
  orca.panels.handle('repo.check', async ({ path: p } = {}) => {
    try {
      const top = (await git(req(p, 'path'), ['rev-parse', '--show-toplevel'])).trim()
      return { ok: true, toplevel: toLocator(top) }
    } catch (e) {
      return { ok: false, error: e.message }
    }
  })

  // Show a worktree in Orca when Orca knows it as a workspace.
  orca.panels.handle('worktree.open', async ({ path: p } = {}) => {
    const ws = (await listWorkspaces(orca)).find((w) => isWorkspaceOf(w, p))
    if (!ws || !orca.host.has('workspace.open')) return { opened: false }
    try {
      await orca.host.call('workspace.open', { workspaceId: ws.id })
      return { opened: true }
    } catch {
      return { opened: false } // e.g. workspace:write not granted on this Orca version
    }
  })
  return ready
}
