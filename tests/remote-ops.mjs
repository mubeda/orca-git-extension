// Git Control on an SSH host, end to end through the worker: every request names its repository by a
// locator (ssh://<host>/<path>) and git and file access must happen "there". A stand-in for ssh runs
// the remote command line with sh on this machine, so quoting, the remote file helpers and the
// routing are all exercised without a server. Run: node tests/remote-ops.mjs
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url)) // works on Windows too
// Windows: not under Temp, which Git's sh shows as /tmp (git itself as C:/…/Temp): the paths would differ
const W = fs.mkdtempSync(path.join(process.platform === 'win32' ? ROOT : os.tmpdir(), process.platform === 'win32' ? '.tmp-remote-' : 'gitx-remote-'))
const gcfg = path.join(W, 'global.gitconfig')
fs.writeFileSync(gcfg, `[user]\n\tname = T\n\temail = t@e\n[init]\n\tdefaultBranch = main\n`)
process.env.GIT_CONFIG_GLOBAL = gcfg
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GITX_CACHE = 'off'
delete process.env.GITX_CACHE_DIR

// the stand-ins for ssh and Orca's CLI: Node scripts, so the test runs on Windows, macOS and Linux
const sshLog = path.join(W, 'ssh.log')
fs.writeFileSync(sshLog, '')
process.env.FAKE_SSH_LOG = sshLog
process.env.FAKE_SSH_HOME = path.join(W, 'home')
process.env.GIT_CONTROL_SSH = path.join(ROOT, 'fake-ssh.mjs')
process.env.GIT_CONTROL_SSH_NO_MUX = '1'
// the server's login shell: its profile prints a greeting and adds a folder to PATH; its rc file, read only
// by an interactive shell (-i), adds another, as nvm and `pnpm setup` do. Each login is noted in
// FAKE_SHELL_LOG, and with FAKE_NO_LOGIN_PATH it answers nothing (a shell that takes no such flags).
const shellLog = path.join(W, 'shell.log')
fs.writeFileSync(shellLog, '')
process.env.FAKE_SHELL_LOG = shellLog
if (process.platform !== 'win32') {
  process.env.SHELL = path.join(W, 'login-shell')
  fs.writeFileSync(
    process.env.SHELL,
    '#!/bin/sh\n[ "$1" = -l ] && { echo login >> "$FAKE_SHELL_LOG"; [ -n "$FAKE_NO_LOGIN_PATH" ] && exit 0; echo "Welcome to the server"; PATH="/login/only/bin:$PATH"; shift; }\n[ "$1" = -i ] && { PATH="/rc/only/bin:$PATH"; shift; }\nexec sh "$@"\n',
    { mode: 0o755 }
  )
}
process.env.GIT_CONTROL_ORCA_BIN = path.join(ROOT, 'fake-orca.mjs')
// a paired Orca server deployed over the SSH target tgt-1, and one behind a loopback tunnel only
process.env.FAKE_ORCA_ENVS = JSON.stringify([
  { id: 'env-1', name: 'paired', endpoints: [{ id: 'e', endpoint: 'ws://127.0.0.1:55059/' }], orcadDeployment: { sshTargetId: 'tgt-1' } },
  { id: 'env-2', name: 'tunnel', endpoints: [{ id: 'e', endpoint: 'ws://127.0.0.9:6768' }] }
])
// each time a paired server is asked for its workspaces; while ORCA_SLOW exists, it answers that late
const orcaLog = path.join(W, 'orca.log')
fs.writeFileSync(orcaLog, '')
process.env.FAKE_ORCA_LOG = orcaLog
const orcaSlow = path.join(W, 'orca-slow')
process.env.FAKE_ORCA_SLOW = orcaSlow
// the server's home folder, with a project 3 levels down
fs.mkdirSync(path.join(W, 'home', 'github', 'team', 'proj'), { recursive: true })
execFileSync('git', ['init', '-q', path.join(W, 'home', 'github', 'team', 'proj')])
// ~/.ssh/config: the alias that logs in to 127.0.0.9 sits in an Included file, after one with another port
fs.mkdirSync(path.join(W, 'conf.d'))
fs.writeFileSync(path.join(W, 'conf.d', 'office'), 'Host wrong-port\n  HostName 127.0.0.9\n  Port 2222\nHost office-alias\n  HostName 127.0.0.9\n  User frank\n')
fs.writeFileSync(path.join(W, 'ssh_config'), `Host *.example other-*\n  User x\n# comment\nInclude ${path.join(W, 'conf.d')}/*\n`)
process.env.GIT_CONTROL_SSH_CONFIG = path.join(W, 'ssh_config')

// symlinks: Windows makes them only with Developer Mode or admin rights; those checks are skipped then
const canSymlink = (() => {
  try {
    fs.symlinkSync(W, path.join(W, '.link-probe'))
    fs.rmSync(path.join(W, '.link-probe'))
    return true
  } catch {
    return false
  }
})()
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
let fails = 0
const ok = (c, n, x = '') => (c || fails++, console.log(`${c ? 'PASS' : 'FAIL'} ${n}${!c && x ? ' :: ' + x : ''}`))

// a repository "on the host", with a name that needs quoting
const repo = path.join(W, "it's a repo $HOME")
const write = (f, t) => (fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }), fs.writeFileSync(path.join(repo, f), t))
const commit = (f, t, m) => (write(f, t), g(repo, 'add', '.'), g(repo, 'commit', '-m', m))
fs.mkdirSync(repo)
g(repo, 'init')
commit('a.txt', '1\n', 'one')
commit('a.txt', '2\n', 'two')

// a server speaks POSIX paths: on Windows the test's "server" folders are /c/Users/… (Git's sh reads those)
const sp = (p) => (process.platform === 'win32' ? '/' + p[0].toLowerCase() + p.slice(2).replace(/\\/g, '/') : p)
const HOST = 'tgt-1' // the Orca SSH target id
// the paired server's own workspaces: Orca's workspace.list has none of them
process.env.FAKE_ORCA_WORKTREES = JSON.stringify({
  'env-1': [
    { id: 'ws-paired', displayName: 'paired', path: sp(repo), branch: 'refs/heads/main' },
    { id: 'ws-old', displayName: 'old', path: '/gone', isArchived: true }
  ]
})
const loc = (p) => `ssh://${HOST}${sp(p)}`
const R = loc(repo)
const QNAME = process.platform === 'win32' ? "new file 'q' & co.txt" : 'new file "q".txt' // needs quoting either way

const opened = []
const storage = new Map()
const handlers = {}
const orca = {
  panels: { handle: (n, f) => (handlers[n] = f), post() {} },
  host: {
    has: (m) => ['workspace.list', 'settings.get', 'editor.open', 'workspace.readContext', 'storage.get', 'storage.set'].includes(m),
    call: async (m, p) => {
      if (m === 'storage.get') return { value: storage.has(p.key) ? JSON.parse(storage.get(p.key)) : null }
      if (m === 'storage.set') return storage.set(p.key, JSON.stringify(p.value)), { ok: true }
      if (m === 'workspace.list')
        return {
          workspaces: [
            { id: 'ws-remote', kind: 'folder', name: 'remote', path: sp(repo), branch: 'main', hostId: `ssh:${encodeURIComponent(HOST)}` },
            { id: 'ws-runtime', kind: 'folder', name: 'paired', path: '/elsewhere', branch: null, hostId: 'runtime:abc' },
            // a paired server's row in Orca's own list too: it must not show twice
            { id: 'ws-paired', kind: 'worktree', name: 'paired', path: sp(repo), branch: 'main', hostId: 'runtime:env-1' },
            { id: 'ws-tunnel', kind: 'folder', name: 'tunnel', path: sp(repo), branch: 'main', hostId: 'runtime:env-2' }
          ],
          truncated: false
        }
      if (m === 'settings.get') return { settings: {} }
      if (m === 'editor.open') return opened.push(p), { opened: true }
      if (m === 'workspace.readContext') return { workspaceId: 'ws-paired', displayName: 'paired', branch: 'x', terminals: [] }
      return {}
    }
  },
  commands: { register() {} },
  events: { on() {} },
  log() {}
}
;(await import(pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href)).default(orca)
const op = (o, args = {}, r = R) => handlers.git({ op: o, repo: r, args })
const dests = () => fs.readFileSync(sshLog, 'utf8').split('\n').filter(Boolean)

try {
  // workspaces: the SSH one is listed by locator; a paired Orca server's too when ssh has a way to it
  // (the SSH target it was deployed over), and not when it has none (a loopback address, or unknown)
  const { workspaces, focused } = await handlers['repo.resolve']({})
  ok(focused === R && workspaces[1].branch === 'main', 'the focused paired-server workspace is found by its id', `${focused} ${workspaces[1]?.branch}`)
  ok(workspaces.length === 2 && workspaces.every((w) => w.path === R && w.host === HOST), 'remote and paired-server workspaces listed by locator', JSON.stringify(workspaces))
  ok(workspaces[1].id === 'ws-paired' && workspaces[1].repoName === path.basename(repo), 'paired-server workspace read over ssh', JSON.stringify(workspaces[1]))
  ok(workspaces[0].repoName === path.basename(repo), 'remote workspace repo name read over ssh', workspaces[0].repoName)
  ok(dests().every((d) => d === HOST), 'ssh reaches the host by the name Orca shows', dests().join(','))

  // status
  write(QNAME, 'x\n')
  const st = await op('status')
  ok(st.toplevel === R, 'status toplevel is a locator', st.toplevel)
  ok(st.branch === 'main' && st.files.some((f) => f.path === QNAME && f.untracked), 'status over ssh', JSON.stringify(st.files))

  // stage + commit with an awkward message; the pre-commit hook notes the PATH it ran with
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nprintf %s "$PATH" > "$(git rev-parse --git-dir)/hook-path"\n', { mode: 0o755 })
  await op('stage', { files: [QNAME] })
  await op('commit', { message: `it's "quoted" $HOME \`x\`` }).catch(async () => g(repo, 'commit', '-m', `it's "quoted" $HOME \`x\``))
  ok(g(repo, 'log', '-1', '--format=%s') === `it's "quoted" $HOME \`x\``, 'commit message passes the remote shell untouched', g(repo, 'log', '-1', '--format=%s'))
  if (process.platform !== 'win32') {
    const hookPath = fs.readFileSync(path.join(repo, '.git', 'hook-path'), 'utf8')
    ok(hookPath.split(':').includes('/login/only/bin'), "a Git hook on the host runs with the login shell's PATH", hookPath)
    ok(hookPath.split(':').includes('/rc/only/bin'), 'that PATH has what the shell\'s rc file adds (nvm, pnpm setup)', hookPath)
  }

  // log and diff
  const log = await op('log', { limit: 10 })
  const commits = log.commits || log
  ok(Array.isArray(commits) && commits.length === 3, 'log over ssh', JSON.stringify(log).slice(0, 200))
  write('a.txt', '3\n')
  ok(/\+3/.test(await op('diff', { file: 'a.txt' })), 'diff over ssh')
  g(repo, 'checkout', '--', 'a.txt')

  // working-tree files: read, write (new folder) + stage, and the outside-the-repo guard
  await op('writeWorkFile', { file: 'dir one/b.txt', text: 'hello\n', stage: true })
  ok(fs.readFileSync(path.join(repo, 'dir one/b.txt'), 'utf8') === 'hello\n' && /dir one\/b.txt/.test(g(repo, 'diff', '--cached', '--name-only')), 'writeWorkFile on the host, staged')
  ok((await op('readWorkFile', { file: 'dir one/b.txt' })) === 'hello\n', 'readWorkFile on the host')
  const outside = await op('readWorkFile', { file: '../outside.txt' }).then(() => null, (e) => e)
  ok(outside && /outside the repository/.test(outside.message), 'outside path rejected on the host', outside?.message)
  fs.writeFileSync(path.join(W, 'secret.txt'), 's')
  // Windows makes symlinks only with Developer Mode or admin rights: the check is skipped there then
  let linked = true
  try {
    fs.symlinkSync(path.join(W, 'secret.txt'), path.join(repo, 'link.txt'))
  } catch (e) {
    if (e.code !== 'EPERM') throw e
    linked = false
    console.log('SKIP symlink escape rejected on the host (symlinks need Developer Mode on Windows)')
  }
  if (linked) {
    const viaLink = await op('readWorkFile', { file: 'link.txt' }).then(() => null, (e) => e)
    ok(viaLink && /outside the repository/.test(viaLink.message), 'symlink escape rejected on the host', viaLink?.message)
    fs.rmSync(path.join(repo, 'link.txt'))
  }
  g(repo, 'commit', '-qm', 'b')

  // a merge conflict: state, sides, conflict text through a temp folder on the host
  g(repo, 'switch', '-qc', 'side')
  commit('a.txt', 'side\n', 'side change')
  g(repo, 'switch', '-q', 'main')
  commit('a.txt', 'main\n', 'main change')
  try {
    g(repo, 'merge', 'side')
  } catch {}
  const cst = await op('status')
  ok(cst.state === 'merge' && cst.sides?.incoming === 'side', 'merge state and sides read from the host', JSON.stringify({ state: cst.state, sides: cst.sides }))
  const ct = await op('conflictText', { file: 'a.txt' })
  ok(/<<<<<<< current[\s\S]*main[\s\S]*>>>>>>> incoming/.test(ct.text) && ct.hasBase, 'conflictText via temp files on the host', ct.text)
  g(repo, 'merge', '--abort')

  // interactive rebase: reword through the host's sh (no Node there), with editors set in the host's
  // environment (issue #13: they must not win over ours; the stand-in ssh passes this one on)
  process.env.GIT_EDITOR = process.env.GIT_SEQUENCE_EDITOR = 'false'
  const base = g(repo, 'rev-parse', 'HEAD~2')
  const todo = await op('rebaseTodo', { base })
  await op('rebaseInteractive', { base, todo: todo.map((t, i) => (i === 0 ? { ...t, action: 'reword', message: 'reworded "on" host' } : { ...t, action: 'pick' })) })
  ok(g(repo, 'log', '-2', '--format=%s').split('\n').includes('reworded "on" host'), 'interactive rebase reword on the host', g(repo, 'log', '-3', '--format=%s'))
  const before2 = +g(repo, 'rev-list', '--count', 'HEAD')
  const plan2 = (await op('rebaseTodo', { base: g(repo, 'rev-parse', 'HEAD~2') })).map((t, i) => ({ ...t, action: i ? 'squash' : 'pick' }))
  const sq = await op('rebaseInteractive', { base: g(repo, 'rev-parse', 'HEAD~2'), todo: plan2 }).then(() => '', (x) => x.message)
  ok(!sq && +g(repo, 'rev-list', '--count', 'HEAD') === before2 - 1, 'interactive rebase squash on the host with GIT_EDITOR=false there', sq)
  delete process.env.GIT_EDITOR
  delete process.env.GIT_SEQUENCE_EDITOR

  // worktrees: listed and added by locator
  await op('worktreeAdd', { path: loc(path.join(W, 'wt two')), newBranch: 'wt-b' })
  const wts = await op('worktrees')
  ok(wts.length === 2 && wts.every((w) => w.path.startsWith(`ssh://${HOST}/`)), 'worktrees listed by locator', JSON.stringify(wts.map((w) => w.path)))
  const wst = await op('status', {}, loc(path.join(W, 'wt two')))
  ok(wst.branch === 'wt-b', 'a worktree locator works as a repository', wst.branch)

  // the Git Control tab and file opening go through editor.open with a workspace-relative path
  await handlers['tab.open']({ repo: R })
  const tabFile = JSON.parse(fs.readFileSync(path.join(repo, 'Git.control'), 'utf8'))
  ok(tabFile.repo === R, 'tab file names the repository by locator', JSON.stringify(tabFile))
  ok(opened.at(-1)?.workspaceId === 'ws-remote' && opened.at(-1)?.path === 'Git.control', 'tab opened in the remote workspace', JSON.stringify(opened))
  ok(fs.readFileSync(path.join(repo, '.git/info/exclude'), 'utf8').includes('Git.control'), 'tab file ignored on the host')
  await handlers['file.open']({ repo: R, file: 'dir one/b.txt' })
  ok(opened.at(-1)?.path === 'dir one/b.txt', 'file opened by workspace-relative path', JSON.stringify(opened.at(-1)))

  // Git.control and .gitignore committed as symlinks: never written through (the file they point to stays)
  const linkGuard = async (dir, r, where) => {
    const victim = path.join(W, `victim-${where}`)
    fs.writeFileSync(victim, 'keep\n')
    for (const f of ['Git.control', '.gitignore']) fs.rmSync(path.join(dir, f), { force: true }), fs.symlinkSync(victim, path.join(dir, f))
    const tabErr = await handlers['tab.open']({ repo: r }).then(() => null, (e) => e)
    ok(tabErr && fs.readFileSync(victim, 'utf8') === 'keep\n', `Git.control symlink not written through (${where})`, tabErr?.message)
    const ignErr = await op('ignore', { pattern: '*.log' }, r).then(() => null, (e) => e)
    ok(ignErr && /symbolic link/.test(ignErr.message) && fs.readFileSync(victim, 'utf8') === 'keep\n', `.gitignore symlink not written through (${where})`, ignErr?.message)
    for (const f of ['Git.control', '.gitignore']) fs.rmSync(path.join(dir, f), { force: true })
  }
  if (canSymlink) await linkGuard(repo, R, 'on the host')
  else console.log('SKIP Git.control / .gitignore symlink checks (symlinks need Developer Mode on Windows)')

  // repo.check gives a locator back
  const chk = await handlers['repo.check']({ path: R })
  ok(chk.ok && chk.toplevel === R, 'repo.check answers with a locator', JSON.stringify(chk))

  // an unreachable host: a clear error, and quickly the second time
  const down = `ssh://down-host${sp(repo)}`
  const e1 = await op('status', {}, down).then(() => null, (e) => e)
  ok(e1 && /Could not reach down-host over SSH/.test(e1.message) && /To fix it:\n1\. .*ssh -o BatchMode=yes down-host/.test(e1.message), 'unreachable host explains, step by step, what to do', e1?.message)
  const before = dests().filter((d) => d === 'down-host').length
  const e2 = await op('status', {}, down).then(() => null, (e) => e)
  ok(e2 && dests().filter((d) => d === 'down-host').length === before, 'unreachable host fails fast without dialing again')

  // a host Orca shows by its address reaches it through the ~/.ssh/config alias for that address
  const n0 = dests().length
  const byIp = await op('status', {}, `ssh://127.0.0.9${sp(repo)}`)
  const used = dests().slice(n0).filter((d) => d !== '127.0.0.9')
  ok(byIp.toplevel === `ssh://127.0.0.9${sp(repo)}` && used.length && used.every((d) => d === 'office-alias'), 'address resolved to its ~/.ssh/config alias (Include, port checked)', dests().slice(n0).join(','))

  // Orca's SSH hosts are servers without being added: their home folder is searched
  const auto = await handlers['servers.repos']({ refresh: true })
  const orcaSrv = auto.servers.find((x) => x.id === 'tgt-9')
  ok(orcaSrv && orcaSrv.source === 'orca' && orcaSrv.label === 'office-orca' && !auto.servers.some((x) => x.id === 'runtime-ssh-1'), "Orca's SSH hosts listed as servers (its own VMs not)", JSON.stringify(auto.servers))
  ok(auto.repos.some((r) => r.path === `ssh://tgt-9${sp(path.join(W, 'home', 'github', 'team', 'proj'))}` && r.hostLabel === 'office-orca'), 'their projects found under ~ without any setup', JSON.stringify(auto.repos.map((r) => r.path)))
  const noRemove = await handlers['servers.remove']({ id: 'tgt-9' }).then(() => null, (e) => e)
  ok(noRemove && /remove it in Orca/.test(noRemove.message) && (await handlers['servers.list']({})).find((x) => x.id === 'tgt-9')?.repoCount === 1, 'an Orca host cannot be removed here, only hidden', noRemove?.message)
  const byAddr = auto.servers.find((x) => x.id === 'tgt-ip')
  ok(byAddr?.label === 'office-alias' && byAddr.orcaName === '127.0.0.9', 'a server Orca names by address is shown by its ~/.ssh/config alias', JSON.stringify(byAddr))
  ok(auto.repos.filter((r) => r.host === 'tgt-ip').every((r) => r.hostLabel === 'office-alias') && auto.repos.some((r) => r.host === 'tgt-ip'), 'its projects are marked with the alias too')
  ok(auto.servers.find((x) => x.id === 'tgt-9')?.orcaName === null, 'a server Orca names by alias keeps that name')
  await handlers['servers.update']({ id: 'tgt-9', hidden: true })
  await handlers['servers.update']({ id: 'tgt-ip', hidden: true })

  // servers: add one, its projects are found (main folders and worktrees, odd names too), hide, remove
  fs.mkdirSync(path.join(W, 'deps', 'node_modules', 'pkg'), { recursive: true })
  g(path.join(W, 'deps', 'node_modules', 'pkg'), 'init', '-q') // inside node_modules: skipped
  fs.mkdirSync(path.join(W, '.hidden', 'r'), { recursive: true })
  g(path.join(W, '.hidden', 'r'), 'init', '-q') // in a hidden folder: skipped
  const added = await handlers['servers.add']({ dest: 'office-alias', roots: sp(W) }) // a folder on the server: POSIX
  ok(added.id === 'office-alias' && !added.error && added.repoCount === 2, 'server added and searched', JSON.stringify(added))
  const choices = await handlers['servers.sshAliases']({})
  const ch = Object.fromEntries(choices.map((c) => [c.name, c]))
  ok(ch['office-alias']?.detail === 'frank@127.0.0.9' && ch['office-alias'].added && ch['wrong-port']?.detail === 'frank@127.0.0.9:2222' && !ch['wrong-port'].added, 'add-server suggestions show where each host connects and which are added', JSON.stringify(choices))
  const found = await handlers['servers.repos']({})
  const paths = found.repos.map((r) => r.path).sort()
  const want = [repo, path.join(W, 'wt two')].map((p) => `ssh://office-alias${sp(p)}`).sort()
  ok(JSON.stringify(paths) === JSON.stringify(want), 'projects found on the server by locator (dependencies and hidden folders skipped)', JSON.stringify(paths))
  ok(found.repos.every((r) => r.hostLabel === 'office-alias' && r.repoName), 'server projects carry the server name')
  const srv = found.servers.find((x) => x.id === 'office-alias')
  ok(srv && srv.source === 'manual' && srv.repoCount === 2 && !srv.error && srv.roots[0] === sp(W), 'server listed with its folders and count', JSON.stringify(srv))
  const viaServer = await op('status', {}, found.repos.find((r) => r.path.endsWith(sp(repo))).path)
  ok(viaServer.branch === 'main', 'a found project opens like any repository')

  // Repo Overview: the servers' projects too, under their server, each read where it is
  const ov = await handlers['repos.overview']({})
  const sr = ov.repos.find((r) => r.path === `ssh://office-alias${sp(repo)}`)
  ok(sr && sr.host === 'office-alias' && sr.source === 'server' && sr.group?.server && sr.group.name === 'office-alias' && sr.branch === 'main' && !sr.error && ov.servers, "Repo Overview lists a server's projects, grouped under the server", JSON.stringify(sr))
  const twin = ov.repos.filter((r) => r.path.toLowerCase() === `ssh://office-alias${sp(repo)}`.toLowerCase())
  ok(twin.length === 1, 'listed once', JSON.stringify(twin.map((r) => r.path)))
  // tags on a server repo and a local one in one go
  const localTag = path.join(W, '.local-tag') // hidden: not one of the server's projects
  g(W, 'init', '-q', localTag)
  g(localTag, 'commit', '-q', '--allow-empty', '-m', 'x')
  for (const d of [localTag, repo]) g(d, 'tag', 'v1.0.0', 'HEAD~0')
  g(repo, 'commit', '-q', '--allow-empty', '-m', 'after tag')
  g(localTag, 'commit', '-q', '--allow-empty', '-m', 'after tag')
  const tagRepos = [`ssh://office-alias${sp(repo)}`, localTag]
  const pats = await handlers['repos.tagPatterns']({ repos: tagRepos })
  ok(pats[0]?.pattern === 'v*' && pats[0].repos === 2, 'tag patterns read on both machines', JSON.stringify(pats))
  const plan = await handlers['repos.tagPlan']({ repos: tagRepos, pattern: 'v*' })
  ok(plan.rows.length === 2 && plan.rows.every((r) => !r.error && r.latest === 'v1.0.0' && r.next === 'v1.0.1') && plan.rows[0].repo === tagRepos[0], 'tags planned for a server repo and a local one together', JSON.stringify(plan.rows))
  const applied = await handlers['repos.tagApply']({ items: plan.rows.map((r) => ({ repo: r.repo, name: r.next, hash: r.hash })), push: false })
  ok(applied.every((a) => a.ok) && applied[0].repo === tagRepos[0] && g(repo, 'tag', '--list', 'v1.0.1') === 'v1.0.1' && g(localTag, 'tag', '--list', 'v1.0.1') === 'v1.0.1', 'each tag made on its own machine', JSON.stringify(applied))
  await handlers['servers.update']({ id: 'office-alias', hidden: true })
  ok((await handlers['servers.repos']({})).repos.length === 0, 'a hidden server lists no projects')
  await handlers['servers.update']({ id: 'office-alias', hidden: false })
  const badRoots = await handlers['servers.update']({ id: 'office-alias', roots: 'relative/dir' }).then(() => null, (e) => e)
  ok(badRoots && /start it with \/ or ~/.test(badRoots.message), 'folders must be absolute or under ~', badRoots?.message)
  const two = (await handlers['servers.update']({ id: 'office-alias', roots: `${sp(W)}; ~/elsewhere` })).find((x) => x.id === 'office-alias')
  ok(two?.roots.length === 2 && two.roots[1] === '~/elsewhere', 'folders separated with ; as in Scan folders', JSON.stringify(two?.roots))
  await handlers['servers.update']({ id: 'office-alias', roots: sp(W) })
  await handlers['servers.repos']({ refresh: true })
  const dup = await handlers['servers.add']({ dest: '-oProxyCommand=x' }).then(() => null, (e) => e)
  ok(dup && /Not a usable ssh destination/.test(dup.message), 'option-like destination refused', dup?.message)
  const downAdd = await handlers['servers.add']({ dest: 'down-host' }).then(() => null, (e) => e)
  ok(downAdd && /Could not reach down-host/.test(downAdd.message), 'unreachable server is not added', downAdd?.message)
  ok(!(await handlers['servers.list']({})).some((x) => x.id === 'down-host'), 'unreachable server left out of the list')
  // a restart: the last answer is shown at once, from storage
  await new Promise((r) => setTimeout(r, 700)) // saved shortly after a search
  ok(JSON.parse(storage.get('serverScans.v1') || '{}')['office-alias']?.dirs?.length === 2, 'found projects kept for the next start', storage.get('serverScans.v1'))
  await handlers['servers.remove']({ id: 'office-alias' })
  const after = await handlers['servers.repos']({})
  ok(!after.servers.some((x) => x.id === 'office-alias') && !after.repos.length, 'removed server and its projects are gone', JSON.stringify(after))

  // a merge request of a repository on a server: its detail, line comments and queued merges use the
  // sign-in saved on that server, which the desktop does not have
  {
    const tokens = new Set(['server-token'])
    const seen = [] // each request of the stand-in service: { method, path, token }
    let release
    let gate = Promise.resolve() // the merge of merge request 4 waits for it
    const service = http.createServer((rq, rs) => {
      rq.resume()
      rq.on('end', async () => {
        const token = rq.headers['private-token'] || String(rq.headers.authorization || '').replace(/^Bearer /, '')
        const p = rq.url.replace(/^\/api\/v4/, '')
        seen.push({ method: rq.method, path: p, token })
        const send = (code, obj) => (rs.writeHead(code, { 'Content-Type': 'application/json' }), rs.end(JSON.stringify(obj)))
        if (!tokens.has(token)) return send(401, { message: '401 Unauthorized' })
        const n = +p.match(/\/merge_requests\/(\d+)/)?.[1]
        if (p === '/user') return send(200, { username: 'me' })
        if (rq.method === 'PUT' && p.endsWith('/merge')) {
          if (n === 4) await gate
          merged.add(n)
          return send(200, { state: 'merged' })
        }
        if (rq.method === 'POST') return send(201, { id: 'x' })
        if (/\/merge_requests\/\d+$/.test(p)) return send(200, { title: `Server MR ${n}`, state: merged.has(n) ? 'merged' : 'opened', detailed_merge_status: 'mergeable', author: { username: 'dev' }, source_branch: 'feature', target_branch: 'main', sha: 'abc', iid: n })
        if (p.endsWith('/approvals')) return send(200, { approvals_required: 0, approved_by: [] })
        if (p.endsWith('/changes')) return send(200, { changes: [{ old_path: 'a', new_path: 'a', diff: '@@ -1 +1 @@\n-x\n+y\n' }], diff_refs: { base_sha: 'b', start_sha: 's', head_sha: 'h' } })
        send(200, [])
      })
    })
    const merged = new Set()
    await new Promise((r) => service.listen(0, '127.0.0.1', r))
    const host = `127.0.0.1:${service.address().port}`
    const item = (number) => ({ provider: 'gitlab', host, protocol: 'http', number, projectId: 42, repo: 'group/proj', title: `Server MR ${number}`, url: `http://${host}/group/proj/-/merge_requests/${number}` })
    const until = async (f) => {
      for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 50))
      return f()
    }
    const puts = (n) => seen.filter((x) => x.method === 'PUT' && x.path.endsWith(`/merge_requests/${n}/merge`)).map((x) => x.token)
    // from here on the server has its own Git config with a login for the service; the desktop's has none
    fs.writeFileSync(path.join(W, 'home', '.gitconfig'), `[user]\n\tname = T\n\temail = t@e\n[init]\n\tdefaultBranch = main\n[credential "http://${host}"]\n\thelper = "!f() { echo username=u; echo password=server-token; }; f"\n`)
    try {
      const d = await handlers['reviews.detail']({ ...item(3), locator: R }).catch((e) => e)
      ok(d?.title === 'Server MR 3' && seen.some((x) => x.token === 'server-token' && x.path.endsWith('/merge_requests/3')), "detail of a merge request uses the server's sign-in", d?.message || JSON.stringify(seen))
      const lc = await handlers['reviews.lineComment']({ item: item(3), locator: R, path: 'a', line: 1, side: 'new', body: 'x' }).catch((e) => e)
      ok(lc?.ok && seen.some((x) => x.method === 'POST' && x.path.endsWith('/merge_requests/3/discussions') && x.token === 'server-token'), "line comment uses the server's sign-in", lc?.message || JSON.stringify(seen))
      // two merge requests of one project queued from two machines: each is merged with the sign-in of the machine that queued it
      fs.appendFileSync(gcfg, `[credential "http://${host}"]\n\thelper = "!f() { echo username=u; echo password=desktop-token; }; f"\n`)
      tokens.add('desktop-token')
      gate = new Promise((r) => (release = r))
      await handlers['reviews.queue']({ items: [item(4)], approve: false })
      const held = await until(() => puts(4).length > 0)
      await handlers['reviews.queue']({ items: [item(3)], approve: false, locator: R })
      release()
      const both = await until(() => puts(3).length > 0 && puts(4).length > 0)
      ok(held && both && puts(3).every((t) => t === 'server-token') && puts(4).every((t) => t === 'desktop-token'), "queued merge uses the server's sign-in", JSON.stringify([held, puts(3), puts(4)]))
      // the same request without the locator runs on this machine, with its own sign-in
      const before = seen.length
      const here = await handlers['reviews.detail'](item(3)).catch((e) => e)
      ok(here?.title === 'Server MR 3' && seen.length > before && !seen.slice(before).some((x) => x.token === 'server-token'), 'a request without a locator runs on this computer', here?.message || JSON.stringify(seen.slice(before)))
      // the server's login changes: a refused token is looked up again, not kept
      fs.writeFileSync(path.join(W, 'home', '.gitconfig'), fs.readFileSync(path.join(W, 'home', '.gitconfig'), 'utf8').replace('server-token', 'server-token-2'))
      tokens.delete('server-token')
      tokens.add('server-token-2')
      await handlers['reviews.detail']({ ...item(3), locator: R }).catch(() => null) // refused with the old token
      const again = await handlers['reviews.detail']({ ...item(3), locator: R }).catch((e) => e)
      ok(again?.title === 'Server MR 3', 'a refused saved login is asked for again', again?.message)
    } finally {
      service.close()
    }
  }

  // a local repository still runs locally
  const local = path.join(W, 'local')
  g(W, 'init', '-q', local)
  const n = dests().length
  const lst = await op('status', {}, local)
  ok(path.resolve(lst.toplevel) === path.resolve(local) && dests().length === n, 'local repository untouched by ssh', lst.toplevel)
  g(local, 'commit', '-q', '--allow-empty', '-m', 'init')
  if (canSymlink) await linkGuard(local, local, 'on this computer')

  // a login shell that gives no PATH is asked once, not before every command
  if (process.platform !== 'win32') {
    const { remote } = await import(pathToFileURL(path.resolve(ROOT, '../worker/hosts.mjs')).href)
    const logins = () => fs.readFileSync(shellLog, 'utf8').split('\n').filter(Boolean).length
    process.env.FAKE_NO_LOGIN_PATH = '1'
    const before = logins()
    const outs = []
    for (let k = 0; k < 3; k++) outs.push((await remote('quiet-host', 'echo hi')).out.toString().trim())
    delete process.env.FAKE_NO_LOGIN_PATH
    ok(logins() - before === 1 && outs.every((o) => o === 'hi'), 'a login shell without an answer is asked once; commands still run', `${logins() - before} ${outs}`)
  }

  // A paired server is asked once a minute, however many changes are made meanwhile; a slow one never
  // holds up the list after its first answer. Last in the test: the clock is moved on, not waited for.
  const asks = () => fs.readFileSync(orcaLog, 'utf8').split('\n').filter((l) => l === 'worktree list env-1').length
  const realNow = Date.now
  const at = (ms) => (Date.now = () => realNow() + ms) // the worker runs in this process: its caches see this clock
  const asked = asks()
  fs.writeFileSync(path.join(repo, 'later.txt'), 'x\n')
  await op('stage', { files: ['later.txt'] }) // a change: the short-lived answers are dropped
  at(15_000) // the 10 s workspace list is over, the minute is not
  const soon = await handlers['repo.resolve']({})
  ok(asks() === asked && soon.workspaces.some((w) => w.id === 'ws-paired'), 'a change to a repository does not ask the paired server again within the minute', `asked ${asks() - asked} more`)
  fs.writeFileSync(orcaSlow, '4000')
  at(5 * 60_000)
  const t0 = performance.now()
  const slow = await handlers['repo.resolve']({})
  const took = Math.round(performance.now() - t0)
  ok(took < 3000 && slow.workspaces.length === soon.workspaces.length, 'a slow paired server does not hold up the list: its last list shows at once', `${took} ms, ${slow.workspaces.length} workspaces`)
  for (let k = 0; k < 30 && asks() === asked; k++) await new Promise((r) => setTimeout(r, 100))
  ok(asks() === asked + 1, 'and it is asked again in the background', `asked ${asks() - asked} more`)
  Date.now = realNow
  fs.rmSync(orcaSlow)

  // Task 6.4(c): same path, two machines (with GITX_CACHE_DIR enabled on a fresh worker)
  {
    const srvApp = path.join(W, 'srv', 'app')
    fs.mkdirSync(srvApp, { recursive: true })
    g(srvApp, 'init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(srvApp, 'f.txt'), '1\n')
    g(srvApp, 'add', '.')
    g(srvApp, 'commit', '-qm', 'init')

    let pipeId = 100
    let pipeTitle = 'Pipeline V1'
    let pipeReqs = 0
    const gl = http.createServer((rq, rs) => {
      rq.resume()
      rq.on('end', () => {
        const u = new URL(rq.url, 'http://127.0.0.1')
        const p = u.pathname.replace(/^\/api\/v4/, '')
        const send = (code, obj) => (rs.writeHead(code, { 'Content-Type': 'application/json' }), rs.end(JSON.stringify(obj)))
        if (p === '/user') return send(200, { id: 1, username: 'me' })
        if (p.endsWith('/pipelines')) {
          pipeReqs++
          return send(200, [{ id: pipeId, status: 'success', ref: 'main', sha: `sha${pipeId}00000`, web_url: `http://${glHost}/team/app/-/pipelines/${pipeId}`, created_at: '2026-12-10T10:00:00Z', updated_at: '2026-12-10T10:01:00Z', source: 'push', user: { username: 'me' } }])
        }
        if (/\/pipelines\/\d+\/jobs$/.test(p)) return send(200, [{ id: 500 + pipeId, name: pipeTitle, stage: pipeTitle, status: 'success', duration: 10, web_url: `http://${glHost}/team/app/-/jobs/${500 + pipeId}` }])
        if (/\/repository\/commits\//.test(p)) return send(200, { id: `sha${pipeId}00000`, title: pipeTitle })
        send(200, [])
      })
    })
    await new Promise((r) => gl.listen(0, '127.0.0.1', r))
    const glHost = `127.0.0.1:${gl.address().port}`
    g(srvApp, 'remote', 'add', 'origin', `http://${glHost}/team/app.git`)
    g(srvApp, 'config', 'gitcontrol.provider', 'gitlab')
    // Hide real gh/glab and configure the server home's Git login for this fake GitLab host
    const savedPath = process.env.PATH
    process.env.PATH = process.env.PATH.split(path.delimiter).filter((d) => !['gh.exe', 'glab.exe', 'gh', 'glab'].some((b) => fs.existsSync(path.join(d, b)))).join(path.delimiter)
    fs.writeFileSync(path.join(W, 'home', '.gitconfig'), `[user]\n\tname = T\n\temail = t@e\n[init]\n\tdefaultBranch = main\n[credential "http://${glHost}"]\n\thelper = "!f() { echo username=me; echo password=shared-token; }; f"\n`)

    const prevCache = process.env.GITX_CACHE
    const prevCacheDir = process.env.GITX_CACHE_DIR
    delete process.env.GITX_CACHE
    process.env.GITX_CACHE_DIR = path.join(W, 'remote-cache')

    const cHandlers = {}
    const cStorage = new Map()
    const cMod = await import(pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href + '?remoteCache=1')
    cMod.default({
      panels: { handle: (n, f) => (cHandlers[n] = f), post() {} },
      host: {
        has: (m) => ['storage.get', 'storage.set', 'settings.get'].includes(m),
        call: async (m, p) => {
          if (m === 'storage.get') return { value: cStorage.has(p.key) ? structuredClone(cStorage.get(p.key)) : undefined }
          if (m === 'storage.set') return (cStorage.set(p.key, structuredClone(p.value)), { ok: true })
          return { settings: {} }
        }
      },
      commands: { register() {} },
      events: { on() {} },
      log() {}
    })
    await cMod._test.ready
    try {
      const locA = `ssh://server-a${sp(srvApp)}`
      const locB = `ssh://server-b${sp(srvApp)}`
      const a1 = await cHandlers.git({ op: 'pipelines', repo: locA, args: { all: true } })
      const reqAfterA = pipeReqs
      ok(a1.items?.[0]?.commitTitle === 'Pipeline V1' && reqAfterA >= 1, 'same path, two machines: server A loads from service', JSON.stringify({ title: a1.items?.[0]?.commitTitle, reqAfterA }))

      const b1 = await cHandlers.git({ op: 'pipelines', repo: locB, args: { all: true } })
      ok(pipeReqs > reqAfterA && b1.cache?.fromCache === false && b1.items?.[0]?.commitTitle === 'Pipeline V1', 'same path, two machines: first call for B reaches server despite A cached', JSON.stringify({ pipeReqs, reqAfterA, cache: b1.cache }))

      pipeId = 101
      pipeTitle = 'Pipeline V2'
      const a2 = await cHandlers.git({ op: 'pipelines', repo: locA, args: { all: true, fresh: true } })
      const bCached = await cHandlers.git({ op: 'pipelines', repo: locB, args: { all: true } })
      const b2 = await cHandlers.git({ op: 'pipelines', repo: locB, args: { all: true, fresh: true } })
      ok(
        a2.items?.[0]?.commitTitle === 'Pipeline V2' && bCached.items?.[0]?.commitTitle === 'Pipeline V1' && bCached.cache?.fromCache === true && b2.items?.[0]?.commitTitle === 'Pipeline V2',
        'same path, two machines: refreshing A leaves B on its earlier answer until B refreshes',
        JSON.stringify({ a2: a2.items?.[0]?.commitTitle, bCached: bCached.items?.[0]?.commitTitle, bFromCache: bCached.cache?.fromCache, b2: b2.items?.[0]?.commitTitle })
      )
    } finally {
      await cMod._test.stop()
      await new Promise((r) => gl.close(r))
      process.env.PATH = savedPath
      if (prevCache === undefined) delete process.env.GITX_CACHE
      else process.env.GITX_CACHE = prevCache
      if (prevCacheDir === undefined) delete process.env.GITX_CACHE_DIR
      else process.env.GITX_CACHE_DIR = prevCacheDir
    }
  }
} catch (e) {
  fails++
  console.log('FAIL (crash)', e.stack)
} finally {
  fs.rmSync(W, { recursive: true, force: true })
}
console.log(fails ? `${fails} failed` : 'all passed')
process.exit(fails ? 1 : 0)
