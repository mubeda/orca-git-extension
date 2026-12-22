import fs from 'node:fs'
import path from 'node:path'
import { ChildProcess, execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { fsx } from '../worker/hosts.mjs'
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')))
const W = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'gitx-ops-')))
fs.rmSync(W, { recursive: true, force: true })
fs.mkdirSync(W, { recursive: true })
const gcfg = path.join(W, 'global.gitconfig')
fs.writeFileSync(gcfg, `[user]\n\tname = T\n\temail = t@e\n[init]\n\tdefaultBranch = main\n`)
process.env.GIT_CONFIG_GLOBAL = gcfg
process.env.GIT_CONFIG_NOSYSTEM = '1'
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
let fails = 0
const ok = (c, n, x = '') => (c || fails++, console.log(`${c ? 'PASS' : 'FAIL'} ${n}${!c && x ? ' :: ' + x : ''}`))
const handlers = {}
const orca = { panels: { handle: (n, f) => (handlers[n] = f), post() {} }, host: { has: () => false, call: async () => ({}) }, commands: { register() {} }, events: { on() {} }, log() {} }
// An editor set where Orca started must not win over the worker's own (issue #13): `false` fails
// at once where git would ask it. The worker keeps this environment; this test's own git does not.
process.env.GIT_EDITOR = process.env.GIT_SEQUENCE_EDITOR = 'false'
// never the person's real Orca: detached tabs open through the stand-in, which notes each open here
process.env.GIT_CONTROL_ORCA_BIN = path.join(ROOT, 'fake-orca.mjs')
process.env.GIT_CONTROL_GH_BIN = path.join(W, 'no-gh')
process.env.GIT_CONTROL_GLAB_BIN = path.join(W, 'no-glab')
const orcaLog = path.join(W, 'orca.log')
fs.writeFileSync(orcaLog, '')
process.env.FAKE_ORCA_LOG = orcaLog
const worker = await import(pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href)
worker.default(orca)
delete process.env.GIT_EDITOR
delete process.env.GIT_SEQUENCE_EDITOR
const repo = path.join(W, 'repo')
const op = (o, args = {}) => handlers.git({ op: o, repo, args })
const write = (f, t) => fs.writeFileSync(path.join(repo, f), t)
const commit = (f, t, m) => (write(f, t), g(repo, 'add', '.'), g(repo, 'commit', '-m', m))
g(W, 'init', repo)
commit('a.txt', '1\n', 'one')
commit('a.txt', '2\n', 'two')
try {
  {
    // a branch and a tag of one name: Git lists the branch as heads/x, and each action still takes the branch
    const dir = path.join(W, 'clash')
    const far = path.join(W, 'clash-far.git')
    g(W, 'init', '--bare', far)
    g(W, 'init', dir)
    const git = (...args) => g(dir, ...args)
    const run = (op, args = {}) => handlers.git({ repo: dir, op, args }).then((x) => x ?? '', (e) => e)
    const save = (f) => (fs.writeFileSync(path.join(dir, f), f), git('add', '.'), git('commit', '-m', f))
    save('base')
    git('remote', 'add', 'origin', far)
    git('switch', '-c', 'feat'); save('feat-work'); git('switch', 'main')
    git('tag', 'feat', 'main'); git('tag', 'main'); save('main-work')
    const tip = git('rev-parse', 'refs/heads/feat')
    const { local } = await run('refs')
    ok(local.some((b) => b.name === 'heads/feat' && b.branch === 'feat') && local.some((b) => b.name === 'heads/main' && b.branch === 'main' && b.current), 'each branch says its own name too', JSON.stringify(local))
    const far1 = await run('push', { branch: 'heads/feat' })
    const own = await run('push')
    ok(git('ls-remote', '--heads', 'origin').split('\n').map((l) => l.split('\t')[1]).join() === 'refs/heads/feat,refs/heads/main', 'both are pushed as branches, by their own names', far1.message || own.message || git('ls-remote', 'origin'))
    const there = (ref, at = far) => g(at, 'for-each-ref', '--format=%(objectname)', ref)
    git('switch', 'feat'); save('feat-more'); save('feat-last'); git('switch', 'main')
    const part = await run('push', { branch: 'heads/feat', hash: git('rev-parse', 'refs/heads/feat~1') })
    ok(there('refs/heads/feat') === git('rev-parse', 'refs/heads/feat~1') && !there('refs/heads/heads'), 'also up to one commit', part.message)
    git('branch', '-f', 'feat', tip)
    const far2 = path.join(W, 'clash-far2.git')
    g(W, 'init', '--bare', far2)
    git('remote', 'add', 'second', far2)
    const to2 = await run('push', { remote: 'second' })
    ok(there('refs/heads/main', far2) === git('rev-parse', 'HEAD') && git('config', 'branch.main.remote') === 'origin', 'the checked-out branch goes to the remote asked for, and tracks the one it did', to2.message)
    git('push', 'origin', 'refs/tags/feat')
    g(far, 'update-ref', '-d', 'refs/heads/feat')
    const gone = await run('remoteBranchDelete', { remote: 'origin', name: 'feat' })
    ok(there('refs/tags/feat') !== '', 'deleting a branch that is gone from the remote leaves the tag of that name', String(gone))
    git('switch', '-c', 'solo'); save('solo-work'); git('switch', 'main'); git('tag', 'solo', 'main')
    const { rows } = await handlers['repos.tagPlan']({ repos: [dir], pattern: 'v*', base: { kind: 'branch', name: 'solo' } })
    ok(rows[0].hash === git('rev-parse', 'refs/heads/solo') && rows[0].at === 'solo', 'a tag planned on it is on its last commit', JSON.stringify(rows[0]))
    git('branch', '-D', 'solo')
    git('branch', 'done', 'refs/heads/main'); git('tag', 'done')
    const clean = await run('branchCleanup')
    const many = await run('branchDeleteMany', { names: clean.merged || [] })
    ok(clean.base === 'main' && clean.merged.join() === 'done' && many[0].ok && !git('for-each-ref', 'refs/heads/done'), 'a merged one is cleaned up', JSON.stringify([clean, many]))
    const up = await run('setUpstream', { branch: 'heads/feat', upstream: 'origin/main' })
    ok(git('config', 'branch.feat.merge') === 'refs/heads/main', 'its upstream is set', up.message)
    const sw = await run('checkout', { ref: 'heads/feat' })
    ok(git('symbolic-ref', 'HEAD') === 'refs/heads/feat', 'it is checked out, not its commit', sw.message)
    const tr = await run('checkout', { ref: 'origin/main', track: true })
    ok(tr.local?.ahead === 0 && tr.local?.behind === 0 && git('symbolic-ref', 'HEAD') === 'refs/heads/main', 'a remote branch is compared with the branch, not the tag', JSON.stringify(tr.local || tr.message))
    const wt = path.join(W, 'clash-wt')
    const add = await run('worktreeAdd', { path: wt, branch: 'heads/feat' })
    ok(fs.existsSync(wt) && g(wt, 'symbolic-ref', 'HEAD') === 'refs/heads/feat', 'a worktree of it is on the branch', add.message)
    git('worktree', 'remove', wt)
    const loose = await run('worktreeAdd', { path: wt, branch: 'heads/feat', detach: true })
    ok(fs.existsSync(wt) && g(wt, 'rev-parse', 'HEAD') === tip, 'a detached one is on its commit', loose.message)
    git('worktree', 'remove', wt)
    const tag = await run('tagDelete', { name: 'tags/feat' })
    ok(!git('tag').split('\n').includes('feat'), 'the tag is deleted by the name Git lists it by', tag.message)
    git('tag', 'feat', 'main')
    const mv = await run('branchRename', { from: 'heads/feat', to: 'feat2' })
    ok(git('rev-parse', 'refs/heads/feat2') === tip, 'it is renamed', mv.message)
    git('tag', 'feat2', 'main'); 
    const nb = await run('branchCreate', { name: 'heads/odd' })
    ok(git('for-each-ref', 'refs/heads/heads/odd') !== '', 'a new branch starts where you are', nb.message)
    const rm = await run('branchDelete', { name: 'heads/feat2', force: true })
    const odd = await run('branchDelete', { name: 'heads/odd' })
    ok(git('for-each-ref', '--format=%(refname)', 'refs/heads') === 'refs/heads/main', 'it is deleted, and so is one really called heads/…', rm.message || odd.message)
    const outer = path.join(W, 'outer'), nested = path.join(outer, 'nested')
    g(W, 'init', outer); fs.mkdirSync(nested)
    const before = await handlers.git({ repo: nested, op: 'status', args: {} })
    g(nested, 'init')
    await handlers['repo.check']({ path: nested + '/' })
    const after = await handlers.git({ repo: nested, op: 'status', args: { fresh: true } })
    ok(path.resolve(before.toplevel) === outer && path.resolve(after.toplevel) === nested, 'a folder of a repository that becomes one is read as its own', JSON.stringify([before.toplevel, after.toplevel]))
    git('config', 'log.decorate', 'full')
    git('tag', 'deco', 'refs/heads/main')
    const [top] = await run('log', { limit: 1, all: true })
    const shown = await run('commitShow', { hash: 'refs/heads/main' })
    ok(top.refs.includes('tag: deco') && !JSON.stringify([top.refs, shown.refs]).includes('refs/'), "the graph's labels are short whatever log.decorate says", JSON.stringify([top.refs, shown.refs]))
    git('branch', 'origin/twin', 'refs/heads/main')
    git('update-ref', 'refs/remotes/origin/twin', git('commit-tree', 'refs/heads/main^{tree}', '-p', 'refs/heads/main', '-m', 'on the remote'))
    const twins = await run('log', { all: true })
    ok(twins.filter((c) => c.refs.includes('origin/twin')).map((c) => [c.subject === 'on the remote', !!c.remotes?.includes('origin/twin')]).join() === 'true,true,false,false', 'a remote branch and a local one of the same name are told apart', JSON.stringify(twins.map((c) => [c.subject, c.refs, c.remotes])))
    const seen = await run('refs')
    const listed = seen.remote.find((b) => b.branch === 'origin/twin')?.name
    const took = await run('checkout', { ref: listed, track: true })
    ok(listed === 'remotes/origin/twin' && git('symbolic-ref', 'HEAD') === 'refs/heads/twin' && git('rev-parse', 'HEAD') === git('rev-parse', 'refs/remotes/origin/twin'), 'the remote one is checked out by the name Git lists it by', took.message)
    // a name that is an option once heads/ or tags/ is taken off never reaches git
    for (const [op, args] of [['checkout', { ref: 'heads/--detach' }], ['checkout', { ref: 'heads/ --detach' }], ['checkout', { ref: ' --detach' }], ['branchDelete', { name: 'heads/--list' }], ['branchRename', { from: 'heads/-f', to: 'twin2' }], ['tagDelete', { name: 'tags/--list' }]]) {
      const said = await run(op, args).then((r) => (r instanceof Error ? r.message : 'ran'), (e) => e.message)
      ok(/may not start with/.test(said) && git('symbolic-ref', 'HEAD') === 'refs/heads/twin', `${op}: an option behind a prefix is refused`, said)
    }
    {
      // names a server or a hand-written config can hold: listed by Git, and an option where Git takes a bare name
      const odd = path.join(W, 'odd')
      g(W, 'init', odd)
      const o = (...a) => g(odd, ...a)
      o('commit', '--allow-empty', '-m', 'one')
      const one = o('rev-parse', 'HEAD')
      o('commit', '--allow-empty', '-m', 'two')
      const ask = (op, args = {}) => handlers.git({ repo: odd, op, args }).then((x) => x ?? '', (e) => e)
      o('config', 'remote.--dry-run.url', 'https://example.invalid/acme/odd.git')
      const pushed = await ask('push', { branch: 'main' })
      ok(/has no remote/.test(pushed.message), 'a remote named like an option is not pushed to', String(pushed.message || pushed))
      o('remote', 'add', 'origin', 'https://github.com/acme/odd.git')
      const out = path.join(W, 'written-by-log')
      for (const target of ['origin/--output=' + out, '--output=' + out]) {
        const info = await handlers['mr.info']({ repo: odd, target }).catch((e) => e)
        ok(/bad branch name/.test(info.message) && !fs.readdirSync(W).some((f) => f.startsWith('written-by-log')), 'a merge request target that is an option is refused', String(info.message))
      }
      o('update-ref', 'refs/tags/--all1', one)
      const { rows: [row] } = await handlers['repos.tagPlan']({ repos: [odd], pattern: '*' })
      ok(row.latest === '--all1' && row.latestHash === one, 'a tag named like an option is read as the tag', JSON.stringify(row))
      const plan = await handlers['repos.tagPlan']({ repos: [odd], pattern: '--merged' }).catch((e) => e)
      ok(/Pick a tag pattern/.test(plan.message), 'a tag pattern that is an option is refused', String(plan.message))
      o('update-ref', 'refs/heads/--detach', one)
      o('symbolic-ref', 'HEAD', 'refs/heads/--detach')
      o('switch', 'main')
      const undo = await ask('undoInfo')
      ok(undo.mode === 'switch' && undo.detach && undo.switchTo === one, 'undo goes back to the commit of a branch named like an option', JSON.stringify(undo))
      const tree = path.join(W, 'odd-tree')
      o('worktree', 'add', '--detach', tree)
      o('update-ref', 'refs/heads/--list', one)
      g(tree, 'symbolic-ref', 'HEAD', 'refs/heads/--list')
      const gone = await ask('worktreeRemove', { path: tree, force: true, deleteBranch: true })
      ok(gone.removed && /may not start with/.test(gone.branchKept) && o('rev-parse', 'refs/heads/--list') === one, 'a worktree is removed and its branch named like an option is kept', JSON.stringify(gone.message || gone))
    }
    const born = path.join(W, 'unborn')
    g(W, 'init', born)
    const first = await handlers.git({ repo: born, op: 'branchCreate', args: { name: 'topic', checkout: true } }).catch((e) => e)
    ok(g(born, 'symbolic-ref', 'HEAD') === 'refs/heads/topic', 'before the first commit a new branch can be switched to', first?.message)
  }
  {
    const dir = path.join(W, 'history')
    g(W, 'init', dir)
    const git = (...args) => g(dir, ...args)
    const read = (op, args = {}) => handlers.git({ repo: dir, op, args })
    const odd = process.platform === 'win32' ? ' space name.txt' : ' space\tline\nname.txt'
    fs.writeFileSync(path.join(dir, odd), 'base\n')
    fs.writeFileSync(path.join(dir, 'binary'), Buffer.from([0, 1, 2]))
    git('add', '.')
    git('commit', '-m', 'root', '-m', 'body')
    const root = git('rev-parse', 'HEAD')
    const calls = []
    const spawn = ChildProcess.prototype.spawn
    try {
      ChildProcess.prototype.spawn = function (opts) {
        const result = spawn.call(this, opts)
        if (opts.file === 'git' && opts.cwd === dir) {
          calls.push(opts.args.slice(1))
        }
        return result
      }
      const detail = await read('commitShow', { hash: root })
      ok(calls.length === 1 && calls[0].includes('--raw') && calls[0].includes('--numstat'), 'cold commit details use one git process')
      ok(detail.hash === root && !detail.parents.length && detail.message === 'root\n\nbody' && detail.author === 'T' && detail.email === 't@e' &&
        JSON.stringify(detail.files) === JSON.stringify([{ status: 'A', path: odd, add: '1', del: '0' }, { status: 'A', path: 'binary', add: '-', del: '-' }]), 'root metadata, unusual path and binary stats', JSON.stringify(detail))
      git('switch', '-c', 'topic')
      git('mv', odd, 'renamed')
      git('commit', '-m', 'rename')
      git('switch', 'main')
      fs.writeFileSync(path.join(dir, 'only-main'), 'main')
      git('add', '.')
      git('commit', '-m', 'main')
      git('merge', '--no-ff', 'topic', '-m', 'merge')
      const merge = await read('commitShow', { hash: 'HEAD' })
      ok(merge.parents.length === 2 && JSON.stringify(merge.files) === JSON.stringify([{ status: 'R', orig: odd, path: 'renamed', add: '0', del: '0' }]), 'merge against first parent retains both rename paths', JSON.stringify(merge.files))

      git('commit', '--allow-empty', '-m', 'moved')
      const empty = await read('commitShow', { hash: 'HEAD' })
      ok(empty.message === 'moved' && empty.files.length === 0, 'empty commit has metadata and no files')
      const subdir = path.join(dir, 'nested')
      fs.mkdirSync(subdir)
      fs.writeFileSync(path.join(dir, '.git/info/attributes'), 'binary diff=bin\n')
      git('config', 'diff.bin.textconv', 'false')
      git('config', 'diff.relative', 'true')
      git('config', 'diff.ignoreSubmodules', 'all')
      fs.writeFileSync(path.join(dir, 'binary'), Buffer.from([0, 3]))
      git('add', 'binary')
      git('update-index', '--add', '--cacheinfo', '160000', root, 'module')
      git('commit', '-m', 'binary and gitlink')
      const configured = await handlers.git({ repo: subdir, op: 'commitShow', args: { hash: 'HEAD' } })
      ok(JSON.stringify(configured.files) === JSON.stringify([
        { status: 'M', path: 'binary', add: '-', del: '-' },
        { status: 'A', path: 'module', add: '1', del: '0' }
      ]), 'commit details ignore textconv, relative paths and hidden submodules', JSON.stringify(configured.files))
      calls.length = 0
      const [inside, status] = await Promise.all([handlers['repo.inside']({ path: dir }), read('status')])
      ok(inside.isRepo && inside.toplevel === status.toplevel && calls.filter((a) => a.includes('--show-toplevel')).length === 1, 'folder scan and status share path discovery')
      await read('refs')
      calls.length = 0
      await read('refs', { fresh: true })
      ok(calls.some((a) => a[0] === 'for-each-ref' && a.includes('refs/heads')), 'a fresh refs retry reads branches even with the same fingerprint')
    } finally {
      ChildProcess.prototype.spawn = spawn
    }
    git('switch', '-c', 'v1')
    git('tag', 'v1')
    const status = await read('status', { fresh: true })
    const current = (await read('refs')).local.find((b) => b.current)
    const [head] = await read('log')
    ok(status.branch === 'v1' && current?.name === 'heads/v1' && status.oid.startsWith(current.hash) &&
      head.hash === status.oid && head.refs[0] === 'HEAD -> v1' && !head.refs.includes('v1') && !head.refs.includes('heads/v1'), 'a branch that shares its name with a tag: refs name it in full, History labels it once', JSON.stringify(head.refs))
  }
  // undo commit → soft
  let u = await op('undoInfo')
  ok(u.mode === 'soft' && /staged/.test(u.description), 'undo commit info', JSON.stringify(u))
  await op('undoLast')
  ok(g(repo, 'log', '-1', '--format=%s') === 'one' && g(repo, 'diff', '--cached', '--name-only') === 'a.txt', 'undo commit')
  g(repo, 'commit', '-m', 'two')
  // checkout → switch back
  g(repo, 'switch', '-c', 'side')
  u = await op('undoInfo')
  ok(u.mode === 'switch' && u.switchTo === 'main', 'undo checkout info', JSON.stringify(u))
  await op('undoLast')
  ok(g(repo, 'branch', '--show-current') === 'main', 'undo checkout switches back')
  // rebase → pre-rebase position
  g(repo, 'switch', 'side')
  commit('s.txt', 's\n', 'side work')
  const pre = g(repo, 'rev-parse', 'HEAD')
  g(repo, 'switch', 'main')
  commit('m.txt', 'm\n', 'main work')
  g(repo, 'switch', 'side')
  g(repo, 'rebase', 'main')
  u = await op('undoInfo')
  ok(u.mode === 'keep' && u.to === pre, 'undo rebase info', JSON.stringify(u))
  await op('undoLast')
  ok(g(repo, 'rev-parse', 'HEAD') === pre, 'undo rebase')
  // not undoable
  g(repo, 'cherry-pick', 'main')
  u = await op('undoInfo')
  ok(!!u.blocked, 'cherry-pick blocked', JSON.stringify(u))
  // checkout discard+clean: failed switch must not clean
  write('untracked.txt', 'x')
  await op('checkout', { ref: 'nope', discard: true, clean: true }).catch(() => {})
  ok(fs.existsSync(path.join(repo, 'untracked.txt')), 'failed switch keeps untracked files')
  await op('checkout', { ref: 'main', discard: true, clean: true })
  ok(!fs.existsSync(path.join(repo, 'untracked.txt')), 'successful switch cleans')
  // stash restore on failed switch
  write('a.txt', 'dirty\n')
  const e = await op('checkout', { ref: 'nope', stash: true }).then(() => null, (x) => x)
  ok(e && fs.readFileSync(path.join(repo, 'a.txt'), 'utf8') === 'dirty\n' && !g(repo, 'stash', 'list'), 'stash restored after failed switch', e?.message)
  g(repo, 'checkout', '--', 'a.txt')
  // squashSince failure restores HEAD
  const head = g(repo, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const se = await op('squashSince', { base: g(repo, 'rev-parse', 'HEAD~2'), message: 'sq' }).then(() => null, (x) => x)
  ok(se && g(repo, 'rev-parse', 'HEAD') === head, 'squash failure restores HEAD', se?.message)
  fs.rmSync(path.join(repo, '.git', 'hooks', 'pre-commit'))
  // commit+push failure (no remote)
  write('c.txt', 'c')
  g(repo, 'add', '.')
  const cp = await op('commit', { message: 'c', push: true })
  ok(cp.committed && cp.pushError, 'commit ok, push error returned', JSON.stringify(cp))
  // ignore newline rejected
  ok(await op('ignore', { pattern: 'a\nb' }).then(() => false, () => true), 'ignore rejects newline')
  // worktree remove: force without forceBranch keeps unmerged branch
  const wt = path.join(W, 'wt')
  g(repo, 'worktree', 'add', '-b', 'wtb', wt)
  fs.writeFileSync(path.join(wt, 'w.txt'), 'w')
  g(wt, 'add', '.')
  g(wt, 'commit', '-m', 'unmerged')
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'd')
  const wr = await op('worktreeRemove', { path: wt, force: true, deleteBranch: true })
  ok(wr.removed && wr.branchKept && g(repo, 'branch', '--list', 'wtb'), 'force keeps unmerged branch, reports branchKept', JSON.stringify(wr))
  g(repo, 'worktree', 'add', wt, 'wtb')
  const wr2 = await op('worktreeRemove', { path: wt, force: true, deleteBranch: true, forceBranch: true })
  ok(wr2.branchDeleted === 'wtb' && !g(repo, 'branch', '--list', 'wtb'), 'forceBranch deletes', JSON.stringify(wr2))
  // workPath escape
  ok(await op('readWorkFile', { file: '../global.gitconfig' }).then(() => false, () => true), 'readWorkFile outside rejected')
  try {
    fs.symlinkSync(W, path.join(repo, 'link'), 'junction')
    ok(await op('readWorkFile', { file: 'link/global.gitconfig' }).then(() => false, () => true), 'symlink escape rejected')
  } catch (x) {
    console.log('SKIP symlink', x.message)
  }
  await op('writeWorkFile', { file: 'sub/new.txt', text: 'n', stage: true }).catch((x) => ok(false, 'write new file', x.message))
  ok(g(repo, 'diff', '--cached', '--name-only').includes('sub/new.txt'), 'writeWorkFile stages new file in new dir')
  // push validation
  ok(await op('push', { remote: '--upload-pack=x' }).then(() => false, (x) => /may not start/.test(x.message)), 'push rejects option-like remote')
  // rebase interactive temp dir (start clean: the writeWorkFile case above staged a file)
  g(repo, 'reset', '-q', '--hard'); g(repo, 'clean', '-fdq')
  const before = fs.readdirSync(process.env.TEMP || '/tmp').filter((f) => f.startsWith('orca-git-rebase-')).length
  const todo = g(repo, 'log', '--reverse', '--format=%H', 'HEAD~2..HEAD').split('\n').map((hash) => ({ action: 'pick', hash }))
  await op('rebaseInteractive', { base: 'HEAD~2', todo })
  const after = fs.readdirSync(process.env.TEMP || '/tmp').filter((f) => f.startsWith('orca-git-rebase-')).length
  ok(after === before, 'rebase temp dir cleaned')
  // GIT_EDITOR / GIT_SEQUENCE_EDITOR=false where Orca started (issue #13): Commit merge and a squash still work
  const gitPath = (p) => path.resolve(repo, g(repo, 'rev-parse', '--git-path', p))
  g(repo, 'switch', '-q', '-c', 'ed-side')
  commit('e.txt', 'side\n', 'ed side')
  g(repo, 'switch', '-q', '-')
  commit('e.txt', 'here\n', 'ed here')
  try { g(repo, 'merge', 'ed-side') } catch {} // stops on the conflict
  write('e.txt', 'both\n')
  g(repo, 'add', 'e.txt')
  const merged = await op('continue').then(() => '', (x) => x.message)
  ok(!merged && !fs.existsSync(gitPath('MERGE_HEAD')) && g(repo, 'log', '-1', '--format=%p').split(' ').length === 2, 'Commit merge with GIT_EDITOR=false in the environment', merged)
  commit('s.txt', '1\n', 'squash one')
  commit('s.txt', '2\n', 'squash two')
  const count = +g(repo, 'rev-list', '--count', 'HEAD')
  const plan = g(repo, 'log', '--reverse', '--format=%H', 'HEAD~2..HEAD').split('\n').map((hash, i) => ({ action: i ? 'squash' : 'pick', hash }))
  const squashed = await op('rebaseInteractive', { base: 'HEAD~2', todo: plan }).then(() => '', (x) => x.message)
  const msg = g(repo, 'log', '-1', '--format=%B')
  ok(!squashed && !fs.existsSync(gitPath('rebase-merge')) && +g(repo, 'rev-list', '--count', 'HEAD') === count - 1 && /squash one/.test(msg) && /squash two/.test(msg), 'interactive rebase squash with GIT_EDITOR and GIT_SEQUENCE_EDITOR=false in the environment', squashed || msg)
  if (fs.existsSync(gitPath('rebase-merge'))) g(repo, 'rebase', '--abort')
  if (fs.existsSync(gitPath('MERGE_HEAD'))) g(repo, 'merge', '--abort')
  // many tags (issue #8): refs over Orca's 1 MiB answer limit come in parts that join back losslessly
  const tip = g(repo, 'rev-parse', 'HEAD')
  const N = 22000
  const lines = Array.from({ length: N }, (_, i) => `create refs/tags/release/v${i}-ทดสอบ-${'x'.repeat(40)} ${tip}`).join('\n') + '\n'
  execFileSync('git', ['update-ref', '--stdin'], { cwd: repo, input: lines })
  const first = await op('refs')
  ok(first?.__parts?.count > 1 && JSON.stringify(first).length < 960 * 1024, 'big refs answer split in parts', JSON.stringify(first?.__parts))
  let joined = first.part
  const last = first.__parts.count - 1
  const early = await handlers['answer.part']({ id: first.__parts.id, index: last })
  ok(last > 1 && (await handlers['answer.part']({ id: first.__parts.id, index: last })).part === early.part, 'last part first, even twice, keeps the others available')
  for (let index = 1; index <= last; index++) {
    const p = index === last ? early : await handlers['answer.part']({ id: first.__parts.id, index })
    ok(Buffer.byteLength(JSON.stringify(p)) <= 960 * 1024, `part ${index} under the limit`)
    joined += p.part
  }
  const all = JSON.parse(joined)
  ok(all.tags.length === N && all.local.some((b) => b.current), 'every tag arrives', all.tags.length)
  ok(await Promise.resolve().then(() => handlers['answer.part']({ id: first.__parts.id, index: 1 })).then(() => false, () => true), 'parts are dropped once fetched')
  // fileText: HEAD, index, working tree, limits, binary, missing, bad revision
  commit('ft.txt', 'one\n', 'fileText base')
  write('ft.txt', 'two\n')
  g(repo, 'add', 'ft.txt')
  write('ft.txt', 'three\n')
  const stagedIdx = g(repo, 'diff', '--cached', '--', 'ft.txt').match(/^index ([0-9a-f]+)\.\.([0-9a-f]+)/m)
  const workIdx = g(repo, 'diff', '--', 'ft.txt').match(/^index ([0-9a-f]+)\.\.([0-9a-f]+)/m)
  const ftHead = await op('fileText', { ref: 'HEAD', file: 'ft.txt' })
  ok(ftHead.text === 'one\n' && ftHead.bytes === 4 && ftHead.id.startsWith(stagedIdx[1]), 'fileText HEAD', JSON.stringify(ftHead))
  const ftIndex = await op('fileText', { ref: ':', file: 'ft.txt' })
  ok(ftIndex.text === 'two\n' && ftIndex.bytes === 4 && ftIndex.id.startsWith(stagedIdx[2]), 'fileText index', JSON.stringify(ftIndex))
  const ftWork = await op('fileText', { ref: '', file: 'ft.txt' })
  ok(ftWork.text === 'three\n' && ftWork.bytes === 6 && ftWork.id.startsWith(workIdx[2]), 'fileText working tree', JSON.stringify(ftWork))
  const lines20k = 'x\n'.repeat(20000)
  write('l20k.txt', lines20k)
  const r20k = await op('fileText', { ref: '', file: 'l20k.txt' })
  ok(r20k.text === lines20k && r20k.bytes === Buffer.byteLength(lines20k) && /^[0-9a-f]{40,}$/.test(r20k.id), 'fileText 20,000 lines returns text')
  write('l20k1.txt', 'x\n'.repeat(20001))
  const r20k1 = await op('fileText', { ref: '', file: 'l20k1.txt' })
  ok(r20k1.tooLarge === true && r20k1.text === undefined, 'fileText 20,001 lines returns tooLarge', JSON.stringify(r20k1))
  // a clean filter (git-lfs, working-tree-encoding, ...): the diff shows the filtered text, the file on disk is not it
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), 'flt.txt filter=up\n')
  g(repo, 'config', 'filter.up.clean', 'tr a-z A-Z')
  g(repo, 'config', 'filter.up.smudge', 'cat')
  write('flt.txt', 'abc\n')
  const rFlt = await op('fileText', { ref: '', file: 'flt.txt' }).then((x) => x, (e) => e)
  ok(rFlt instanceof Error && /filter/i.test(rFlt.message), 'fileText refuses a working-tree file that goes through a Git filter', JSON.stringify(rFlt?.message ?? rFlt))
  fs.rmSync(path.join(repo, '.git', 'info', 'attributes'))
  fs.rmSync(path.join(repo, 'flt.txt'))
  // a textconv diff driver: the diff shows converted text at every revision, so no whole file anywhere
  commit('tc.txt', 'abc\n', 'textconv base')
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), 'tc.txt diff=up\n')
  g(repo, 'config', 'diff.up.textconv', 'tr a-z A-Z <')
  const rTcHead = await op('fileText', { ref: 'HEAD', file: 'tc.txt' }).then((x) => x, (e) => e)
  const rTcWork = await op('fileText', { ref: '', file: 'tc.txt' }).then((x) => x, (e) => e)
  ok(rTcHead instanceof Error && rTcWork instanceof Error, 'fileText refuses a file whose diff goes through textconv', JSON.stringify([rTcHead?.message ?? rTcHead, rTcWork?.message ?? rTcWork]))
  const rDiffSet = (fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), 'tc.txt diff\n'), await op('fileText', { ref: 'HEAD', file: 'tc.txt' }).then((x) => x, (e) => e))
  ok(rDiffSet?.text === 'abc\n', 'fileText still reads a file marked plain diff', JSON.stringify(rDiffSet?.message ?? rDiffSet))
  fs.rmSync(path.join(repo, '.git', 'info', 'attributes'))
  g(repo, 'config', '--unset', 'diff.up.textconv')
  write('big.txt', Buffer.alloc(2 * 1024 * 1024 + 1, 'a'))
  let sizeCalls = 0
  let readCalls = 0
  const origSize = fsx.size
  const origRead = fsx.read
  fsx.size = (...a) => (sizeCalls++, origSize(...a))
  fsx.read = (...a) => (readCalls++, origRead(...a))
  let rBig
  try {
    rBig = await op('fileText', { ref: '', file: 'big.txt' })
  } finally {
    fsx.size = origSize
    fsx.read = origRead
  }
  ok(rBig.tooLarge === true && sizeCalls === 1 && readCalls === 0, 'fileText 2 MB + 1 byte returns tooLarge without reading content', JSON.stringify({ rBig, sizeCalls, readCalls }))
  write('bin.dat', Buffer.from('abc\x00def\n'))
  const rBin = await op('fileText', { ref: '', file: 'bin.dat' })
  ok(rBin.binary === true && rBin.text === undefined, 'fileText NUL byte returns binary', JSON.stringify(rBin))
  const rMissingWork = await op('fileText', { ref: '', file: 'nope.txt' }).then(() => null, (e) => e)
  ok(rMissingWork && rMissingWork.code === 'action_failed', 'fileText missing working-tree file rejects', rMissingWork?.message)
  const rMissingHead = await op('fileText', { ref: 'HEAD', file: 'nope.txt' }).then(() => null, (e) => e)
  ok(rMissingHead && rMissingHead.code === 'action_failed', 'fileText missing HEAD file rejects', rMissingHead?.message)
  const rBadRef = await op('fileText', { ref: '--help', file: 'ft.txt' }).then(() => null, (e) => e)
  ok(rBadRef && /bad revision/.test(rBadRef.message) && rBadRef.code === 'action_failed', 'fileText --help rejects with bad revision', rBadRef?.message)
  if (process.platform !== 'win32') {
    write('example.txt', 'normal\n')
    write('0:example.txt', 'colon\n')
    g(repo, 'add', '--', 'example.txt', '0:example.txt')
    const colonId = g(repo, 'hash-object', '0:example.txt')
    const ftColon = await op('fileText', { ref: ':', file: '0:example.txt' })
    ok(ftColon.text === 'colon\n' && ftColon.bytes === 6 && ftColon.id === colonId, 'fileText index reads colon-prefixed filename', JSON.stringify(ftColon))
  }
  // Orca checkpoint refs stay out of "All branches" (issue #25): no checkpoint-only commits, no
  // checkpoint labels, in the graph, search, paging and details; other refs as before, refs kept.
  {
    const cp = path.join(W, 'checkpoints')
    const gc = (...a) => g(cp, ...a)
    const opc = (o, args = {}) => handlers.git({ op: o, repo: cp, args })
    g(W, 'init', cp)
    gc('config', 'log.initialDecorationSet', 'all') // labels for every ref, as some users set it
    gc('commit', '--allow-empty', '-m', 'base')
    const base = gc('rev-parse', 'HEAD')
    gc('update-ref', 'refs/orca/checkpoints/s1/t1/a', base) // on a commit that is also on main
    gc('switch', '-q', '-c', 'feat')
    gc('commit', '--allow-empty', '-m', 'feature work')
    gc('switch', '-q', '--detach', 'main')
    gc('commit', '--allow-empty', '-m', 'orca checkpoint ref=1')
    const cpOnly = gc('rev-parse', 'HEAD')
    gc('update-ref', 'refs/orca/checkpoints/s1/t1/b', cpOnly)
    gc('switch', '-q', 'main')
    gc('commit', '--allow-empty', '-m', 'main work')
    gc('update-ref', 'refs/custom/keep', 'HEAD')
    gc('tag', 'v1', base)
    const all = await opc('log', { all: true })
    const subjects = all.map((c) => c.subject)
    const labels = all.flatMap((c) => c.refs)
    ok(!subjects.includes('orca checkpoint ref=1') && ['main work', 'feature work', 'base'].every((s) => subjects.includes(s)), 'All branches leaves out checkpoint-only commits', subjects.join('|'))
    ok(!labels.some((r) => r.includes('refs/orca/')) && labels.includes('feat') && labels.includes('tag: v1') && labels.includes('refs/custom/keep'), 'All branches drops checkpoint labels, keeps the others', labels.join('|'))
    const found = await opc('log', { all: true, search: 'checkpoint' })
    ok(!found.some((c) => c.hash === cpOnly), 'search over all branches leaves out checkpoint commits', JSON.stringify(found.map((c) => c.subject)))
    const page = await opc('log', { all: true, limit: 1, skip: 2 })
    ok(page.length === 1 && page[0].subject === 'base', 'paging over all branches skips checkpoint commits', JSON.stringify(page.map((c) => c.subject)))
    const shown = await opc('commitShow', { hash: base })
    ok(!shown.refs.some((r) => r.includes('refs/orca/')) && shown.refs.includes('tag: v1'), 'commit details drop checkpoint labels', JSON.stringify(shown.refs))
    const own = await opc('log', { all: false })
    ok(!own.flatMap((c) => c.refs).some((r) => r.includes('refs/orca/')), 'this branch drops checkpoint labels', JSON.stringify(own.map((c) => c.refs)))
    ok(gc('for-each-ref', '--format=%(refname)', 'refs/orca').split('\n').length === 2 && gc('rev-parse', 'refs/orca/checkpoints/s1/t1/b') === cpOnly, 'checkpoint refs still exist afterwards')
  }

  // ---------- detached tabs ----------
  {
    const DAY = 24 * 3600 * 1000
    const opens = () => fs.readFileSync(orcaLog, 'utf8').split('\n').filter((l) => l.startsWith('file open'))
    const age = (f, ms) => fs.utimesSync(f, new Date(Date.now() - ms), new Date(Date.now() - ms))
    const fresh = (name) => {
      const r = path.join(W, name)
      g(W, 'init', r)
      fs.writeFileSync(path.join(r, 'f.txt'), 'f\n')
      g(r, 'add', '.')
      g(r, 'commit', '-m', 'f')
      return r.replaceAll(path.sep, '/') // as Git writes it, on Windows too
    }
    const tr = fresh('tabs')
    const hash = g(tr, 'rev-parse', 'HEAD')
    const sheet = { kind: 'commit', hash }
    const dir = path.join(tr, '.git-control')
    const key = worker.tabKey(tr, sheet)
    ok(/^[0-9a-f]{10}$/.test(key), 'tabKey is 10 hex digits', key)
    if (process.platform !== 'win32') {
      // a checkout whose folder name ends in a space keeps that space (Windows does not allow such names)
      const sp = fresh('trail dir ')
      const ds = await handlers['tab.detach']({ repo: sp, sheet: { kind: 'commit', hash: g(sp, 'rev-parse', 'HEAD') }, label: 'Commit x' })
      const chk = await handlers['repo.check']({ path: sp })
      ok(ds.file.startsWith(path.join(sp, '.git-control') + path.sep) && fs.existsSync(ds.file) && chk.toplevel === sp, 'a checkout whose folder name ends in a space keeps that space', JSON.stringify([ds.file, chk.toplevel]))
    }
    const before = opens().length
    const d1 = await handlers['tab.detach']({ repo: tr, sheet, label: 'Commit abc1234' })
    ok(d1.opened && d1.file === path.join(dir, `Commit abc1234 ${key}.gitgraph`), 'detach writes the label and key file in .git-control', JSON.stringify(d1))
    const saved = JSON.parse(fs.readFileSync(d1.file, 'utf8'))
    ok(saved.repo === tr && saved.sheet.kind === 'commit' && saved.sheet.hash === hash && saved.key === key && Object.keys(saved).join() === 'repo,sheet,key,sig', 'the tab file holds repo, sheet, key and its signature', JSON.stringify(saved))
    // the signature covers the repository, the view and the key: the file as written passes, a changed one does not
    const verify = (desc) => handlers['tab.verify']({ desc }).then((r) => r.ok)
    const { sig, ...unsigned } = saved
    ok((await verify(saved)) === true, 'the tab file the worker wrote passes its check')
    ok(!(await verify(unsigned)) && !(await verify({ ...saved, repo: tr + '-other' })) && !(await verify({ ...saved, sheet: { ...saved.sheet, hash: 'f'.repeat(40) } })) && !(await verify({ ...saved, key: '0123456789' })) && !(await verify({ ...saved, folder: tr })) && !(await verify({ ...saved, sig: 'a'.repeat(64) })) && !(await verify({ ...saved, sig: 'zz' })) && !(await verify(null)), 'an unsigned or changed tab file fails its check')
    ok(opens().length === before + 1 && opens().at(-1) === `file open ${d1.file} path:${path.normalize(tr)}`, 'detach opens the file once in its worktree', opens().at(-1))
    ok(g(tr, 'status', '--porcelain') === '', 'detach leaves git status empty (R6-S1)', g(tr, 'status', '--porcelain'))
    const d2 = await handlers['tab.detach']({ repo: tr, sheet, label: 'Commit abc1234' })
    ok(d2.file === d1.file && opens().length === before + 2, 'a second detach opens the same file again', d2.file)
    // the secret lives in the plugin's storage: a worker started later opens the tabs an earlier one signed, a
    // secret that cannot be kept signs nothing, and a failed read never makes a new one
    const freshWorker = async (n, store) => {
      const hs = {}
      const sets = []
      const m = await import(new URL(`../worker/main.mjs?fresh=${n}`, import.meta.url).href)
      m.default({ ...orca, panels: { handle: (k, f) => (hs[k] = f), post() {} }, host: { has: (x) => x === 'storage.get' || x === 'storage.set', call: async (x, p) => (x === 'storage.get' ? store.get(p) : x === 'storage.set' ? (sets.push(p.key), store.set(p)) : {}) } })
      return { hs, sets }
    }
    const kept = new Map()
    const mem = { get: async ({ key }) => ({ value: kept.get(key) ?? null }), set: async ({ key, value }) => (kept.set(key, value), { ok: true }) }
    const w1 = await freshWorker(1, mem)
    const made = await w1.hs['tab.detach']({ repo: tr, sheet: { kind: 'commit', hash, title: 'kept' }, label: 'Kept secret' })
    const madeDoc = JSON.parse(fs.readFileSync(made.file, 'utf8'))
    const w2 = await freshWorker(2, mem)
    ok(w1.sets.length === 1 && (await w1.hs['tab.verify']({ desc: madeDoc })).ok && (await w2.hs['tab.verify']({ desc: madeDoc })).ok && w2.sets.length === 0, 'a worker started later opens the tab an earlier one signed, with the one stored secret', JSON.stringify({ sets1: w1.sets, sets2: w2.sets }))
    ok(!(await verify(madeDoc)), 'a tab signed with another secret fails the check')
    const w3 = await freshWorker(3, { get: async () => ({ value: null }), set: async () => { throw new Error('storage is full') } })
    // the full tab's file is signed too; with a secret that cannot be kept nothing is written or opened, for a new
    // item and for the full tab, and the files signed before stay as they are
    await handlers['tab.open']({ repo: tr })
    const fullFile = path.join(tr, 'Git.control')
    const fullText = fs.readFileSync(fullFile, 'utf8')
    ok((await verify(JSON.parse(fullText))) === true && Object.keys(JSON.parse(fullText)).join() === 'repo,sig', 'the full tab file is signed and passes its check', fullText)
    const listed = () => fs.readdirSync(dir).sort().join('|')
    const [opens0, dir0] = [opens().length, listed()]
    const refused = await w3.hs['tab.detach']({ repo: tr, sheet: { kind: 'worktree', file: 'unkept.txt' }, label: 'Unkept secret' }).then(() => 'opened', (e) => e.message)
    const refusedFull = await w3.hs['tab.open']({ repo: tr }).then(() => 'opened', (e) => e.message)
    ok(refused === 'storage is full' && refusedFull === 'storage is full' && listed() === dir0 && opens().length === opens0 && fs.readFileSync(fullFile, 'utf8') === fullText, 'a secret that cannot be kept writes and opens no tab, and leaves the signed files as they are', JSON.stringify({ refused, refusedFull, opened: opens().length - opens0 }))
    let reads = 0
    const w4 = await freshWorker(4, { get: async ({ key }) => { if (key === 'tabSecret.v1' && reads++ === 0) throw new Error('storage not ready'); return mem.get({ key }) }, set: mem.set })
    const early = await w4.hs['tab.verify']({ desc: madeDoc }).then((r) => r.ok, (e) => e.message)
    ok(early === 'storage not ready' && w4.sets.length === 0 && (await w4.hs['tab.verify']({ desc: madeDoc })).ok, 'a failed read of the secret makes no new one, and the next check reads it again', JSON.stringify({ early, sets: w4.sets }))
    const d3 = await handlers['tab.detach']({ repo: tr, sheet: { ...sheet, title: 'new' }, label: 'Commit renamed' })
    ok(d3.file === d1.file && fs.readdirSync(dir).length === 1, 'a renamed item keeps its file (R5-S4)', JSON.stringify(fs.readdirSync(dir)))
    if (process.platform !== 'win32') {
      // the sidebar may name the repository by another path than git's top (a link, a sub-folder)
      const alias = path.join(W, 'tabs-alias')
      fs.symlinkSync(tr, alias)
      const da = await handlers['tab.detach']({ repo: alias, sheet, label: 'Commit abc1234' })
      ok(da.file === d1.file && fs.readdirSync(dir).length === 1, 'the same commit through a linked path keeps one file', da.file)
      const ds = await handlers['tab.detach']({ repo: tr + '/', sheet, label: 'Commit abc1234' })
      ok(ds.file === d1.file, 'a trailing slash keeps one file', ds.file)
    }
    fs.writeFileSync(d1.file, 'not json')
    await handlers['tab.detach']({ repo: tr, sheet, label: 'Commit abc1234' })
    const repaired = (() => { try { return JSON.parse(fs.readFileSync(d1.file, 'utf8')) } catch { return null } })()
    ok(repaired?.key === key && repaired?.sheet?.hash === hash, 'detach repairs a damaged tab file of the same item', fs.readFileSync(d1.file, 'utf8'))
    age(d1.file, 8 * DAY)
    await handlers['tab.detach']({ repo: tr, sheet, label: 'Commit abc1234' })
    ok(Date.now() - fs.statSync(d1.file).mtimeMs < DAY, 'detaching an old item again marks its file as used', String(fs.statSync(d1.file).mtime))
    // a Detach or a touch sent while another Detach in the folder runs never loses its file to that one's tidying
    {
      const rr = fresh('tidy-race')
      const sheetB = { kind: 'commit', hash: g(rr, 'rev-parse', 'HEAD') }
      const keyB = worker.tabKey(rr, sheetB)
      const first = await handlers['tab.detach']({ repo: rr, sheet: sheetB, label: 'B' })
      await new Promise((r) => setTimeout(r, 300)) // its own tidying done
      const rm0 = fsx.rm
      const touch0 = fsx.touch
      let release
      const slowRm = async (...a) => (await new Promise((r) => setTimeout(r, 300)), rm0(...a)) // a slow removal, as over SSH
      try {
        // B is detached again while A's tidying is held removing B's old file: B waits, then makes the file anew
        let removing
        const removingB = new Promise((r) => (removing = r))
        const held = new Promise((r) => (release = r))
        fsx.rm = async (f, ...a) => (f === first.file && (removing(), await held), rm0(f, ...a))
        age(first.file, 8 * DAY)
        const late = (ms) => new Promise((r) => setTimeout(r, ms, false))
        const aDone = await Promise.race([handlers['tab.detach']({ repo: rr, sheet: { kind: 'mrDetail', number: 1 }, label: 'A' }).then(() => true), late(5000)])
        const started = aDone && (await Promise.race([removingB.then(() => true), late(2000)]))
        ok(started, 'the tidying removes the old file (the race below is real)', JSON.stringify({ aDone }))
        if (started) {
          const pb = handlers['tab.detach']({ repo: rr, sheet: sheetB, label: 'B' })
          await new Promise((r) => setTimeout(r, 200)) // B sent while the removal is held
          release()
          const again = await Promise.race([pb, late(5000)])
          await new Promise((r) => setTimeout(r, 300))
          ok(again && again.file === first.file && fs.existsSync(again.file), 'a Detach sent while the tidying removes its old file still leaves its file there', JSON.stringify({ again: again?.file, there: again && fs.existsSync(again.file) }))
        } else release() // the race was not reached: nothing may stay held
        if (fs.existsSync(first.file)) {
          age(first.file, 8 * DAY)
          // the touch lands between the tidying's listing and its removal: it waits for a removal to start (at most 0.5 s)
          let rmAsked = false
          fsx.rm = async (...a) => ((rmAsked = true), slowRm(...a))
          fsx.touch = async (f, ...a) => {
            if (f === first.file) for (let i = 0; i < 25 && !rmAsked; i++) await new Promise((r) => setTimeout(r, 20))
            return touch0(f, ...a)
          }
          const pc = handlers['tab.detach']({ repo: rr, sheet: { kind: 'mrDetail', number: 2 }, label: 'C' })
          const pt = handlers['tab.touch']({ repo: rr, key: keyB })
          const [, touched] = await Promise.race([Promise.all([pc, pt]), late(5000).then(() => [null, { timedOut: true }])])
          await new Promise((r) => setTimeout(r, 900))
          ok(touched.touched && fs.existsSync(first.file), 'a touch sent during a Detach keeps the file it marks as used', JSON.stringify({ touched, there: fs.existsSync(first.file) }))
        } else ok(false, 'a touch sent during a Detach keeps the file it marks as used (not run: the file B left is gone)')
      } finally {
        release?.() // never left holding a removal
        fsx.rm = rm0
        fsx.touch = touch0
      }
    }
    // git init in a folder not made yet makes it
    {
      const made = path.join(W, 'init-new', 'deeper')
      await handlers.git({ op: 'init', repo: null, args: { path: made } })
      ok(fs.existsSync(path.join(made, '.git')), 'git init in a folder not made yet makes the folder and the repository', made)
    }
    const lbl = worker.tabLabel('!315 a/b:c' + 'x'.repeat(60))
    ok(!/[/:]/.test(lbl) && lbl.length <= 40 && lbl.startsWith('!315 a-b-c'), 'tabLabel replaces unsafe characters and keeps 40 (R5-S2)', lbl)
    const d4 = await handlers['tab.detach']({ repo: tr, sheet: { kind: 'mrDetail', number: 315 }, label: '!315 ../../a/b:c\\d' + 'y'.repeat(60) })
    ok(path.dirname(d4.file) === dir && path.basename(d4.file).length <= 40 + 1 + 10 + 9, 'an unsafe label stays inside .git-control (R5-S2)', d4.file)
    ok(worker.tabKey(tr, { kind: 'mrDetail', number: 315, title: 'a' }) === worker.tabKey(tr, { kind: 'mrDetail', number: 315, title: 'b' }), 'tabKey ignores the title')
    ok(worker.tabKey(tr, { kind: 'mrDetail', number: 315 }) !== worker.tabKey(tr, { kind: 'mrDiff', number: 315 }), 'tabKey differs by view kind')
    ok(g(tr, 'status', '--porcelain') === '', 'git status stays empty after more tabs')

    // refusals (R6-S3): nothing written, nothing deleted, nothing opened
    const refuses = async (name, r, extra = {}) => {
      const n = opens().length
      const e = await handlers['tab.detach']({ repo: r, sheet, label: 'Commit x', ...extra }).then(() => null, (x) => x)
      ok(e && /tab folder/.test(e.message) && opens().length === n, name + ' refuses with a tab folder message and opens nothing', e?.message)
    }
    const out = path.join(W, 'outside')
    fs.mkdirSync(out)
    fs.writeFileSync(path.join(out, 'keep.gitgraph'), 'x')
    age(path.join(out, 'keep.gitgraph'), 30 * DAY)
    if (process.platform !== 'win32') {
      const rl = fresh('tabs-link')
      fs.symlinkSync(out, path.join(rl, '.git-control'))
      g(rl, 'add', '.git-control')
      g(rl, 'commit', '-m', 'link')
      await refuses('a committed .git-control link', rl)
      ok(JSON.stringify(fs.readdirSync(out)) === '["keep.gitgraph"]', 'the link target is untouched', JSON.stringify(fs.readdirSync(out)))
    }
    const rt = fresh('tabs-tracked')
    fs.mkdirSync(path.join(rt, '.git-control'))
    fs.writeFileSync(path.join(rt, '.git-control', 'x.gitgraph'), 'x')
    g(rt, 'add', '.git-control')
    g(rt, 'commit', '-m', 'tracked')
    age(path.join(rt, '.git-control', 'x.gitgraph'), 30 * DAY)
    await refuses('a tracked file in .git-control', rt)
    ok(JSON.stringify(fs.readdirSync(path.join(rt, '.git-control'))) === '["x.gitgraph"]', 'the tracked folder is untouched')
    const ru = fresh('tabs-unignored')
    fs.writeFileSync(path.join(ru, '.gitignore'), '!/.git-control/\n!.git-control/**\n')
    g(ru, 'add', '.gitignore')
    g(ru, 'commit', '-m', 'unignore')
    await refuses('an un-ignored .git-control', ru)
    ok(!fs.existsSync(path.join(ru, '.git-control')), 'no folder is made for an un-ignored .git-control')
    const rd = fresh('tabs-unignored-dir')
    fs.writeFileSync(path.join(rd, '.gitignore'), '!/.git-control/\n')
    g(rd, 'add', '.gitignore')
    g(rd, 'commit', '-m', 'unignore dir')
    await refuses('a .git-control folder un-ignored (its files still ignored)', rd)

    // Reword from a commit view names the commit it shows: never amend another one after HEAD moved
    const rw = fresh('tabs-reword')
    const shown = g(rw, 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(rw, 'g.txt'), 'g\n')
    g(rw, 'add', '.')
    g(rw, 'commit', '-m', 'moved on')
    const moved = g(rw, 'rev-parse', 'HEAD')
    const rwErr = await handlers.git({ op: 'rewordLast', repo: rw, args: { message: 'renamed', expect: shown } }).then(() => null, (e) => e)
    ok(rwErr && g(rw, 'rev-parse', 'HEAD') === moved, 'reword refuses when HEAD is no longer the commit shown', rwErr?.message)
    await handlers.git({ op: 'rewordLast', repo: rw, args: { message: 'renamed', expect: moved } })
    ok(g(rw, 'log', '-1', '--format=%s') === 'renamed', 'reword of the commit shown still works')
    // a locked index makes reword wait; HEAD moving meanwhile (another command committed) stops it
    const atLock = g(rw, 'rev-parse', 'HEAD')
    const lock = path.join(rw, '.git', 'index.lock')
    fs.writeFileSync(lock, '')
    const waiting = handlers.git({ op: 'rewordLast', repo: rw, args: { message: 'wrong one', expect: atLock } }).then(() => null, (e) => e)
    await new Promise((r) => setTimeout(r, 120))
    const landed = g(rw, 'commit-tree', `${atLock}^{tree}`, '-p', atLock, '-m', 'landed meanwhile')
    g(rw, 'update-ref', 'HEAD', landed)
    fs.rmSync(lock)
    const lockErr = await waiting
    ok(lockErr && g(rw, 'log', '-1', '--format=%s') === 'landed meanwhile', 'reword waiting on a locked index refuses once HEAD moved meanwhile', lockErr?.message || g(rw, 'log', '-1', '--format=%s'))

    // a local diff's file is part of its identity; a merge request diff's selected file is not
    const kk = (sheet) => worker.tabKey('/r', sheet)
    ok(kk({ kind: 'worktree', file: 'a.txt' }) !== kk({ kind: 'worktree', file: 'b.txt' }) && kk({ kind: 'index', file: 'a.txt' }) !== kk({ kind: 'index', file: 'b.txt' }), 'two files\' working-tree or staged diffs are two tabs')
    ok(kk({ kind: 'commitFile', rev: 'c', file: 'a.txt' }) !== kk({ kind: 'commitFile', rev: 'c', file: 'b.txt' }) && kk({ kind: 'compareFile', a: 'x', b: 'y', file: 'a.txt' }) !== kk({ kind: 'compareFile', a: 'x', b: 'y', file: 'b.txt' }), 'two files of one commit or one comparison are two tabs')
    ok(kk({ kind: 'mrDiff', provider: 'gitlab', number: 1, file: 'a.txt' }) === kk({ kind: 'mrDiff', provider: 'gitlab', number: 1, file: 'b.txt' }), 'a merge request diff stays one tab whatever file is selected')
    // a pipeline run is one tab whichever list it was opened from; two lists are two tabs
    const PJ = { provider: 'gitlab', host: 'gitlab.com', path: 'g/p' }
    ok(kk({ kind: 'pipelines', project: PJ, branch: 'main', pipelineId: 7 }) === kk({ kind: 'pipelines', project: PJ, sha: 'abc1234', pipelineId: 7 }), 'one run opened from a branch or from a commit is one tab')
    const runByBranch = await handlers['tab.detach']({ repo: tr, sheet: { kind: 'pipelines', project: PJ, branch: 'main', pipelineId: 7 }, label: 'Pipelines main' })
    const runBySha = await handlers['tab.detach']({ repo: tr, sheet: { kind: 'pipelines', project: PJ, sha: 'abc1234', pipelineId: 7 }, label: 'Pipelines abc1234' })
    ok(runByBranch.file === runBySha.file, 'detaching one run from a branch and from a commit opens one tab file', JSON.stringify([runByBranch.file, runBySha.file].map((f) => path.basename(f))))
    ok(kk({ kind: 'pipelines', project: PJ, branch: 'main' }) !== kk({ kind: 'pipelines', project: PJ, branch: 'dev' }) && kk({ kind: 'pipelines', project: PJ, branch: 'main', pipelineId: 7 }) !== kk({ kind: 'pipelines', project: PJ, branch: 'main', pipelineId: 8 }), 'two lists or two runs are two tabs')

    // fileStatus: one path's state, whatever the rest of the tree holds
    const fsr = fresh('file-status')
    const st = async (file) => (await handlers.git({ op: 'fileStatus', repo: fsr, args: { file } }))?.state
    fs.writeFileSync(path.join(fsr, 'f.txt'), 'changed\n')
    ok((await st('f.txt')) === 'modified', 'fileStatus: a changed tracked file is modified', await st('f.txt'))
    g(fsr, 'add', 'f.txt')
    ok((await st('f.txt')) === 'staged', 'fileStatus: a staged file is staged', await st('f.txt'))
    fs.writeFileSync(path.join(fsr, 'f.txt'), 'changed again\n')
    ok((await st('f.txt')) === 'both', 'fileStatus: staged and changed again is both', await st('f.txt'))
    g(fsr, 'commit', '-qam', 'c')
    ok((await st('f.txt')) === 'clean', 'fileStatus: a committed file is clean', await st('f.txt'))
    fs.mkdirSync(path.join(fsr, 'newdir', 'deep'), { recursive: true })
    fs.writeFileSync(path.join(fsr, 'newdir', 'deep', 'n.txt'), 'n\n')
    ok((await st('newdir/deep/n.txt')) === 'untracked', 'fileStatus: a file in an untracked folder is untracked', await st('newdir/deep/n.txt'))
    ok((await st('nope.txt')) === 'gone', 'fileStatus: a missing file is gone', await st('nope.txt'))
    fs.mkdirSync(path.join(fsr, 'many'))
    for (let i = 0; i < 3100; i++) fs.writeFileSync(path.join(fsr, 'many', `u${i}.txt`), '')
    fs.writeFileSync(path.join(fsr, 'zz-last.txt'), 'z\n')
    ok((await st('zz-last.txt')) === 'untracked', 'fileStatus: one file among more than 3,000 untracked ones', await st('zz-last.txt'))
    ok((await st('f.txt')) === 'clean', 'fileStatus: a clean file among more than 3,000 untracked ones', await st('f.txt'))
    for (const odd of ['-notes.txt', ...(process.platform === 'win32' ? [] : ['trail ']), 'star[AB].txt']) {
      fs.writeFileSync(path.join(fsr, odd), 'x\n')
      ok((await st(odd)) === 'untracked', `fileStatus takes the name exactly: ${JSON.stringify(odd)}`, await st(odd))
    }
    fs.writeFileSync(path.join(fsr, 'starA.txt'), 'x\n')
    g(fsr, 'add', 'starA.txt')
    ok((await st('star[AB].txt')) === 'untracked', 'fileStatus reads a name with [AB] as that file, not as a pattern', await st('star[AB].txt'))
    // stage and discard take that name as the one file too: starA.txt keeps its change
    g(fsr, 'add', 'star[AB].txt')
    g(fsr, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'stars', '--', ':(literal)star[AB].txt', 'starA.txt')
    // a commit's or a comparison's diff of that one file: starA.txt changed in the same commit stays out
    const stars = g(fsr, 'rev-parse', 'HEAD')
    const oneCommit = JSON.stringify(await handlers.git({ op: 'commitFileDiff', repo: fsr, args: { hash: stars, file: 'star[AB].txt' } }))
    const oneCompare = JSON.stringify(await handlers.git({ op: 'compareFileDiff', repo: fsr, args: { a: stars + '^', b: stars, file: 'star[AB].txt' } }))
    ok(oneCommit.includes('star[AB].txt') && oneCompare.includes('star[AB].txt') && !oneCommit.includes('starA.txt') && !oneCompare.includes('starA.txt'), 'commit and comparison diffs of star[AB].txt show only that file', oneCommit.slice(0, 200))
    fs.writeFileSync(path.join(fsr, 'star[AB].txt'), 'changed\n')
    fs.writeFileSync(path.join(fsr, 'starA.txt'), 'changed too\n')
    await handlers.git({ op: 'stage', repo: fsr, args: { files: ['star[AB].txt'] } })
    const stagedOnly = g(fsr, 'diff', '--cached', '--name-only')
    await handlers.git({ op: 'unstage', repo: fsr, args: { files: ['star[AB].txt'] } })
    await handlers.git({ op: 'discard', repo: fsr, args: { files: ['star[AB].txt'] } })
    ok(stagedOnly === 'star[AB].txt' && fs.readFileSync(path.join(fsr, 'starA.txt'), 'utf8') === 'changed too\n' && fs.readFileSync(path.join(fsr, 'star[AB].txt'), 'utf8') === 'x\n', 'stage and discard of star[AB].txt touch only that file', JSON.stringify([stagedOnly, fs.readFileSync(path.join(fsr, 'starA.txt'), 'utf8')]))
    fs.writeFileSync(path.join(fsr, 'starA.txt'), 'x\n')
    // Discard is for one file: a name that is now a folder of tracked files is refused, and their edits stay
    fs.mkdirSync(path.join(fsr, 'cfgdir'))
    fs.writeFileSync(path.join(fsr, 'cfgdir', 'settings.json'), 'a\n')
    g(fsr, 'add', 'cfgdir')
    g(fsr, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'cfg', '--', 'cfgdir')
    fs.writeFileSync(path.join(fsr, 'cfgdir', 'settings.json'), 'edited\n')
    const dirErr = await handlers.git({ op: 'discard', repo: fsr, args: { files: ['cfgdir'] } }).then(() => null, (e) => e)
    ok(!!dirErr && fs.readFileSync(path.join(fsr, 'cfgdir', 'settings.json'), 'utf8') === 'edited\n', 'discard of a name that is a folder is refused and the edits inside it stay', dirErr?.message)
    // the same for an untracked name, and nothing is discarded at all when one name of the call is refused
    fs.mkdirSync(path.join(fsr, 'notesdir'))
    fs.writeFileSync(path.join(fsr, 'notesdir', 'draft.txt'), 'keep\n')
    fs.writeFileSync(path.join(fsr, 'starA.txt'), 'mixed\n')
    const untErr = await handlers.git({ op: 'discard', repo: fsr, args: { files: ['starA.txt'], untracked: ['notesdir'] } }).then(() => null, (e) => e)
    ok(!!untErr && fs.existsSync(path.join(fsr, 'notesdir', 'draft.txt')) && fs.readFileSync(path.join(fsr, 'starA.txt'), 'utf8') === 'mixed\n', 'discard of an untracked name that is a folder is refused, and the other files of the call stay', untErr?.message)
    await handlers.git({ op: 'discard', repo: fsr, args: { untracked: ['notesdir/'] } })
    ok(!fs.existsSync(path.join(fsr, 'notesdir')), 'an untracked folder named as a folder (with /) is still discarded')
    // a committed file whose name is now a folder of new files on disk, and an untracked file that is now an
    // empty folder: refused before anything is discarded (git would replace or remove the folder)
    fs.rmSync(path.join(fsr, 'f.txt'))
    fs.mkdirSync(path.join(fsr, 'f.txt'))
    fs.writeFileSync(path.join(fsr, 'f.txt', 'new.txt'), 'keep\n')
    const swapErr = await handlers.git({ op: 'discard', repo: fsr, args: { files: ['f.txt'] } }).then(() => null, (e) => e)
    ok(!!swapErr && fs.existsSync(path.join(fsr, 'f.txt', 'new.txt')), 'discard of a committed file now a folder of new files is refused and they stay', swapErr?.message)
    // Stage file and Unstage file are for one file too: the new files inside stay unstaged
    const stageErr = await handlers.git({ op: 'stage', repo: fsr, args: { files: ['f.txt'], single: true } }).then(() => null, (e) => e)
    const unstageErr = await handlers.git({ op: 'unstage', repo: fsr, args: { files: ['f.txt'], single: true } }).then(() => null, (e) => e)
    ok(/is a folder now; nothing was staged$/.test(stageErr?.message || '') && /is a folder now; nothing was unstaged$/.test(unstageErr?.message || '') && !g(fsr, 'diff', '--cached', '--name-only'), 'stage and unstage of a committed file now a folder are refused and nothing is staged', `${stageErr?.message} | ${unstageErr?.message}`)
    // Stage all (and a folder's Stage) send the deletion with the files that replaced it: all of it is staged
    await handlers.git({ op: 'stage', repo: fsr, args: { files: ['f.txt', 'f.txt/new.txt'] } })
    const bothStaged = g(fsr, 'diff', '--cached', '--name-status')
    await handlers.git({ op: 'unstage', repo: fsr, args: { files: ['f.txt', 'f.txt/new.txt'] } })
    ok(/^D\tf\.txt$/m.test(bothStaged) && /^A\tf\.txt\/new\.txt$/m.test(bothStaged) && !g(fsr, 'diff', '--cached', '--name-only'), 'a list with the deleted file and the files of its folder is staged and unstaged in full', bothStaged)
    fs.rmSync(path.join(fsr, 'f.txt'), { recursive: true })
    g(fsr, 'checkout', '--', 'f.txt')
    // a submodule's staged removal (its checkout still on disk) is unstaged: HEAD's submodule comes back
    const subDir = path.join(fsr, 'subm')
    fs.mkdirSync(subDir)
    g(subDir, 'init', '-q')
    fs.writeFileSync(path.join(subDir, 'a.txt'), 'a\n')
    g(subDir, 'add', 'a.txt')
    g(subDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'sub')
    g(fsr, '-c', 'advice.addEmbeddedRepo=false', 'add', 'subm')
    g(fsr, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'add sub', '--', 'subm')
    g(fsr, 'rm', '-q', '--cached', 'subm')
    const subErr = await handlers.git({ op: 'unstage', repo: fsr, args: { files: ['subm'], single: true } }).then(() => null, (e) => e)
    ok(!subErr && g(fsr, 'ls-files', '-s', '--', 'subm').startsWith('160000 '), 'unstaging a staged submodule removal brings the submodule back', subErr?.message)
    // with files staged in its place, the name is a folder again: refused, and those files stay staged
    g(fsr, 'rm', '-q', '--cached', 'subm')
    fs.rmSync(path.join(subDir, '.git'), { recursive: true })
    g(fsr, 'add', '--', 'subm/a.txt')
    const subFilesErr = await handlers.git({ op: 'unstage', repo: fsr, args: { files: ['subm'], single: true } }).then(() => null, (e) => e)
    ok(/is a folder now; nothing was unstaged$/.test(subFilesErr?.message || '') && g(fsr, 'diff', '--cached', '--name-only').includes('subm/a.txt'), 'with files staged where the submodule was, its name is refused and they stay staged', subFilesErr?.message)
    // the same with that folder gone from disk: the files git keeps under the name still count
    fs.renameSync(subDir, subDir + '-away')
    const goneErr = await handlers.git({ op: 'unstage', repo: fsr, args: { files: ['subm'], single: true } }).then(() => null, (e) => e)
    fs.renameSync(subDir + '-away', subDir)
    ok(/is a folder now; nothing was unstaged$/.test(goneErr?.message || '') && g(fsr, 'diff', '--cached', '--name-only').includes('subm/a.txt'), 'with the folder gone from disk, files staged under the name still refuse it', goneErr?.message)
    g(fsr, 'rm', '-r', '-q', '--cached', 'subm')
    g(fsr, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'drop sub')
    fs.rmSync(subDir, { recursive: true })
    // a commit (and a comparison) where a file became a folder: the file's diff is its deletion only
    fs.writeFileSync(path.join(fsr, 'swap[1].txt'), 'old\n')
    g(fsr, 'add', '--', ':(literal)swap[1].txt')
    g(fsr, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'swap file', '--', ':(literal)swap[1].txt')
    g(fsr, 'rm', '-q', '--', ':(literal)swap[1].txt')
    fs.mkdirSync(path.join(fsr, 'swap[1].txt'))
    fs.writeFileSync(path.join(fsr, 'swap[1].txt', 'inside.txt'), 'new\n')
    g(fsr, 'add', '--', ':(literal)swap[1].txt/inside.txt')
    const swapStaged = JSON.stringify(await handlers.git({ op: 'diff', repo: fsr, args: { file: 'swap[1].txt', staged: true } }))
    ok(swapStaged.includes('-old') && !swapStaged.includes('inside.txt'), 'the staged diff of a file that became a folder shows only its deletion', swapStaged.slice(0, 300))
    g(fsr, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'swap to folder')
    const swapHash = g(fsr, 'rev-parse', 'HEAD')
    const swapCommit = JSON.stringify(await handlers.git({ op: 'commitFileDiff', repo: fsr, args: { hash: swapHash, file: 'swap[1].txt' } }))
    const swapCompare = JSON.stringify(await handlers.git({ op: 'compareFileDiff', repo: fsr, args: { a: swapHash + '^', b: swapHash, file: 'swap[1].txt' } }))
    ok(swapCommit.includes('-old') && swapCompare.includes('-old') && !swapCommit.includes('inside.txt') && !swapCompare.includes('inside.txt'), 'the diff of a file that became a folder in the commit shows only its deletion', swapCommit.slice(0, 160))
    // Accept a side in a conflict: only the file named, never a file its name matches as a pattern
    const pk = fresh('pick-side')
    for (const f of ['pick[AB].txt', 'pickA.txt']) fs.writeFileSync(path.join(pk, f), 'base\n')
    g(pk, 'add', '.')
    g(pk, 'commit', '-qm', 'base')
    g(pk, 'checkout', '-q', '-b', 'other')
    for (const f of ['pick[AB].txt', 'pickA.txt']) fs.writeFileSync(path.join(pk, f), 'theirs\n')
    g(pk, 'commit', '-qam', 'theirs')
    g(pk, 'checkout', '-q', '-')
    for (const f of ['pick[AB].txt', 'pickA.txt']) fs.writeFileSync(path.join(pk, f), 'ours\n')
    g(pk, 'commit', '-qam', 'ours')
    try { g(pk, 'merge', '-q', 'other') } catch {}
    fs.writeFileSync(path.join(pk, 'pickA.txt'), 'manual\n')
    await handlers.git({ op: 'useSide', repo: pk, args: { file: 'pick[AB].txt', side: 'theirs' } })
    const pickState = { named: fs.readFileSync(path.join(pk, 'pick[AB].txt'), 'utf8'), other: fs.readFileSync(path.join(pk, 'pickA.txt'), 'utf8'), unmerged: g(pk, 'diff', '--name-only', '--diff-filter=U') }
    ok(pickState.named === 'theirs\n' && pickState.other === 'manual\n' && pickState.unmerged === 'pickA.txt', 'accepting a side for pick[AB].txt leaves pickA.txt and its edit alone', JSON.stringify(pickState))
    // saving a resolved conflict stages that file only: pickA.txt stays unmerged
    g(pk, 'checkout', '-q', '-m', '--', ':(literal)pick[AB].txt')
    await handlers.git({ op: 'writeWorkFile', repo: pk, args: { file: 'pick[AB].txt', text: 'resolved\n', stage: true } })
    ok(g(pk, 'diff', '--name-only', '--diff-filter=U') === 'pickA.txt', 'saving pick[AB].txt as resolved leaves pickA.txt unmerged', g(pk, 'diff', '--name-only', '--diff-filter=U'))
    // a side accepted for a name that is a folder of conflicts now (a menu left open): the folder's files keep their edits
    const pd = fresh('pick-dir')
    fs.mkdirSync(path.join(pd, 'p'))
    fs.writeFileSync(path.join(pd, 'p', 'child.txt'), 'base\n')
    g(pd, 'add', '.')
    g(pd, 'commit', '-qm', 'base')
    g(pd, 'checkout', '-q', '-b', 'other')
    fs.writeFileSync(path.join(pd, 'p', 'child.txt'), 'theirs\n')
    g(pd, 'commit', '-qam', 'theirs')
    g(pd, 'checkout', '-q', '-')
    fs.writeFileSync(path.join(pd, 'p', 'child.txt'), 'ours\n')
    g(pd, 'commit', '-qam', 'ours')
    try { g(pd, 'merge', '-q', 'other') } catch {}
    fs.writeFileSync(path.join(pd, 'p', 'child.txt'), 'manual\n')
    await handlers.git({ op: 'useSide', repo: pd, args: { file: 'p', side: 'theirs' } }).catch(() => {})
    const childState = { text: fs.readFileSync(path.join(pd, 'p', 'child.txt'), 'utf8'), unmerged: g(pd, 'diff', '--name-only', '--diff-filter=U') }
    ok(childState.text === 'manual\n' && childState.unmerged === 'p/child.txt', 'accepting a side for a name that is a folder now leaves its conflicted files alone', JSON.stringify(childState))
    // a side accepted for a conflicted file that is a folder on disk now: refused, the folder's files stay
    const pf = fresh('pick-file')
    fs.writeFileSync(path.join(pf, 'p'), 'base\n')
    g(pf, 'add', '.')
    g(pf, 'commit', '-qm', 'base')
    g(pf, 'checkout', '-q', '-b', 'other')
    fs.writeFileSync(path.join(pf, 'p'), 'theirs\n')
    g(pf, 'commit', '-qam', 'theirs')
    g(pf, 'checkout', '-q', '-')
    fs.writeFileSync(path.join(pf, 'p'), 'ours\n')
    g(pf, 'commit', '-qam', 'ours')
    try { g(pf, 'merge', '-q', 'other') } catch {}
    fs.renameSync(path.join(pf, 'p'), path.join(pf, 'p.aside'))
    fs.mkdirSync(path.join(pf, 'p'))
    fs.writeFileSync(path.join(pf, 'p', 'notes.txt'), 'keep\n')
    const sideErr = await handlers.git({ op: 'useSide', repo: pf, args: { file: 'p', side: 'theirs' } }).then(() => null, (e) => e)
    ok(!!sideErr && fs.readFileSync(path.join(pf, 'p', 'notes.txt'), 'utf8') === 'keep\n', 'accepting a side for a conflicted file that is a folder now is refused and its files stay', sideErr?.message)
    // before the first commit there is no HEAD to go back to: one file is unstaged from the index
    const unborn = path.join(W, 'unborn-unstage')
    g(W, 'init', '-q', unborn)
    const noHead = (() => { try { g(unborn, 'rev-parse', '--verify', '-q', 'HEAD'); return false } catch { return true } })()
    fs.writeFileSync(path.join(unborn, 'a.txt'), 'a\n')
    fs.writeFileSync(path.join(unborn, 'b.txt'), 'b\n')
    g(unborn, 'add', '.')
    await handlers.git({ op: 'unstage', repo: unborn, args: { files: ['a.txt'], single: true } })
    const unbornLeft = g(unborn, 'status', '--porcelain')
    ok(noHead && (unbornLeft === '?? a.txt\nA  b.txt' || unbornLeft === 'A  b.txt\n?? a.txt'), 'one file is unstaged before the first commit, the other stays staged', JSON.stringify(unbornLeft))
    // one file staged or unstaged: never what HEAD keeps under a folder of the same name
    const fod = fresh('file-over-dir')
    fs.mkdirSync(path.join(fod, 'p'))
    fs.writeFileSync(path.join(fod, 'p', 'child.txt'), 'c\n')
    g(fod, 'add', '.')
    g(fod, 'commit', '-qm', 'dir')
    fs.rmSync(path.join(fod, 'p'), { recursive: true })
    fs.writeFileSync(path.join(fod, 'p'), 'file\n')
    await handlers.git({ op: 'stage', repo: fod, args: { files: ['p'], single: true } })
    const stagedOne = g(fod, 'diff', '--cached', '--name-status')
    g(fod, 'add', '-A')
    await handlers.git({ op: 'unstage', repo: fod, args: { files: ['p'], single: true } })
    const leftStaged = g(fod, 'diff', '--cached', '--name-status')
    ok(stagedOne === 'A\tp\nD\tp/child.txt' && leftStaged === 'D\tp/child.txt', 'Stage file on p stages it over its old folder, and Unstage file on p leaves the deletion of p/child.txt staged', JSON.stringify([stagedOne, leftStaged]))
    if (process.platform !== 'win32') {
      // a backslash is part of a name here: saving a\b.txt stages that file, not a/b.txt
      const bs = fresh('back-slash')
      fs.mkdirSync(path.join(bs, 'a'))
      fs.writeFileSync(path.join(bs, 'a', 'b.txt'), 'x\n')
      fs.writeFileSync(path.join(bs, 'a\\b.txt'), 'x\n')
      g(bs, 'add', '.')
      g(bs, 'commit', '-qm', 'both')
      fs.writeFileSync(path.join(bs, 'a', 'b.txt'), 'edited\n')
      await handlers.git({ op: 'writeWorkFile', repo: bs, args: { file: 'a\\b.txt', text: 'saved\n', stage: true } })
      const cachedNames = execFileSync('git', ['diff', '--cached', '--name-only', '-z'], { cwd: bs, encoding: 'utf8' }).split('\0').filter(Boolean)
      ok(cachedNames.length === 1 && cachedNames[0] === 'a\\b.txt', 'saving a file whose name has a backslash stages that file', JSON.stringify(cachedNames))
    }
    // a regular file is no folder to initialize
    const plainFile = path.join(W, 'plain-file')
    fs.writeFileSync(plainFile, 'x\n')
    const plainAns = await handlers['repo.inside']({ path: plainFile, fresh: true })
    ok(plainAns.isDir === false && plainAns.taken === true, 'repo.inside says a regular file is not a folder and is in the way', JSON.stringify(plainAns))
    const none = await handlers['repo.inside']({ path: path.join(W, 'not-made-yet'), fresh: true })
    ok(none.isDir === false && none.taken === false, 'repo.inside says nothing is in the way of a path not made yet (git init makes it)', JSON.stringify(none))
    if (process.platform !== 'win32') {
      fs.symlinkSync(plainFile, path.join(W, 'link-to-file'))
      fs.symlinkSync(path.join(W, 'nowhere'), path.join(W, 'link-broken'))
      fs.mkdirSync(path.join(W, 'a-dir'))
      fs.symlinkSync(path.join(W, 'a-dir'), path.join(W, 'link-to-dir'))
      const kinds = await Promise.all(['link-to-file', 'link-broken', 'link-to-dir'].map((n) => handlers['repo.inside']({ path: path.join(W, n), fresh: true }).then((v) => [v.isDir, v.taken])))
      ok(JSON.stringify(kinds) === '[[false,true],[false,true],[true,false]]', 'repo.inside: a link to a file or a broken link is not a folder and is in the way, a link to a folder is a folder', JSON.stringify(kinds))
    }
    // Open path asks for the folder as it is now, not the minute-old answer
    const ins = path.join(W, 'inside-now')
    fs.mkdirSync(ins)
    const insBefore = await handlers['repo.inside']({ path: ins })
    g(W, 'init', '-q', path.join(ins, 'kid'))
    const cached = await handlers['repo.inside']({ path: ins })
    const now = await handlers['repo.inside']({ path: ins, fresh: true })
    ok(insBefore.isDir && !insBefore.children.length && !cached.children.length && now.children.length === 1, 'repo.inside with fresh reads the folder again', JSON.stringify([insBefore.children.length, cached.children.length, now.children.length]))
    g(fsr, 'rm', '-q', '-r', '--', ':(literal)swap[1].txt')
    g(fsr, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'swap gone')
    fs.mkdirSync(path.join(fsr, 'emptied'))
    fs.writeFileSync(path.join(fsr, 'starA.txt'), 'mixed\n')
    const emptyErr = await handlers.git({ op: 'discard', repo: fsr, args: { files: ['starA.txt'], untracked: ['emptied'] } }).then(() => null, (e) => e)
    ok(!!emptyErr && fs.existsSync(path.join(fsr, 'emptied')) && fs.readFileSync(path.join(fsr, 'starA.txt'), 'utf8') === 'mixed\n', 'an untracked name that is now an empty folder is refused too, with nothing discarded', emptyErr?.message)
    fs.rmSync(path.join(fsr, 'emptied'), { recursive: true, force: true })
    fs.writeFileSync(path.join(fsr, 'starA.txt'), 'x\n')
    // reads stay out of the command log, with --literal-pathspecs in front of them too
    const logged = (await handlers.git({ op: 'gitLog', repo: fsr })).map((e) => e.cmd).filter((c) => /^git (--literal-pathspecs )?(status|diff|show)\b/.test(c))
    ok(!logged.length, 'diff, status and show reads stay out of the command log', logged.slice(0, 3).join(' | '))
    g(fsr, 'rm', '-q', '--cached', 'f.txt')
    const putBack = await handlers.git({ op: 'fileStatus', repo: fsr, args: { file: 'f.txt' } })
    ok(putBack.state === 'both' && putBack.untracked === true, 'fileStatus: a staged deletion with the file put back untracked', JSON.stringify(putBack))

    // stashes by their commit: a newer stash or a dropped one never makes another stash shown or applied
    const sr = fresh('stash-hash')
    const stashOp = (op, args) => handlers.git({ op, repo: sr, args })
    fs.writeFileSync(path.join(sr, 'f.txt'), 'A change\n')
    g(sr, 'stash', 'push', '-q', '-m', 'A')
    const hashA = g(sr, 'rev-parse', 'stash@{0}')
    fs.writeFileSync(path.join(sr, 'f.txt'), 'B change\n')
    g(sr, 'stash', 'push', '-q', '-m', 'B')
    const shownA = await stashOp('stashShow', { hash: hashA }).catch((e) => e.message)
    ok(String(shownA).includes('A change') && !String(shownA).includes('B change'), 'stashShow by hash shows that stash after a newer one (R14-S1)', String(shownA).slice(0, 120))
    // a stash made between the check and the use (the test hook runs once there) changes nothing
    worker.testHooks.stashBetween = () => {
      worker.testHooks.stashBetween = null
      fs.writeFileSync(path.join(sr, 'f.txt'), 'C change\n')
      g(sr, 'stash', 'push', '-q', '-m', 'C')
    }
    await stashOp('stashApply', { hash: hashA })
    ok(fs.readFileSync(path.join(sr, 'f.txt'), 'utf8') === 'A change\n', 'stashApply by hash applies that stash even when another is made meanwhile (R14-S1)', fs.readFileSync(path.join(sr, 'f.txt'), 'utf8'))
    g(sr, 'checkout', '--', 'f.txt')
    ok(String(await stashOp('stashShow', { ref: 'stash@{0}' }).catch((e) => e.message)).includes('C change'), 'stashShow by position still works')
    const posA = g(sr, 'stash', 'list', '--format=%gd %H').split('\n').find((l) => l.endsWith(hashA)).split(' ')[0]
    g(sr, 'stash', 'drop', '-q', posA)
    const showGone = await stashOp('stashShow', { hash: hashA }).then(() => null, (e) => e.message)
    const applyGone = await stashOp('stashApply', { hash: hashA }).then(() => null, (e) => e.message)
    ok(showGone === 'stash not found' && applyGone === 'stash not found' && g(sr, 'status', '--porcelain') === '', 'a dropped stash is not found, and nothing is applied (R10-S3)', `${showGone} | ${applyGone}`)

    // the ignore rule covers the top's tab folder only, never a project's own nested .git-control
    const rn = fresh('tabs-nested')
    fs.mkdirSync(path.join(rn, 'pkg', '.git-control'), { recursive: true })
    fs.writeFileSync(path.join(rn, 'pkg', '.git-control', 'settings.json'), '{}')
    await handlers['tab.detach']({ repo: rn, sheet: { kind: 'commit', hash: g(rn, 'rev-parse', 'HEAD') }, label: 'Commit n' })
    ok(g(rn, 'status', '--porcelain', '--untracked-files=all').includes('pkg/.git-control/settings.json'), 'a nested .git-control stays visible to git', g(rn, 'status', '--porcelain', '--untracked-files=all'))

    // a folder workspace holding repositories: the tab lives in the folder
    const abc = path.join(W, 'ABC')
    fs.mkdirSync(abc)
    g(abc, 'init', 'A')
    g(abc, 'init', 'B')
    const ra = path.join(abc, 'A').replaceAll(path.sep, '/')
    fs.writeFileSync(path.join(ra, 'a.txt'), 'a\n')
    g(ra, 'add', '.')
    g(ra, 'commit', '-m', 'a')
    const excludeA = fs.readFileSync(path.join(ra, '.git', 'info', 'exclude'), 'utf8')
    const fsheet = { kind: 'commit', hash: g(ra, 'rev-parse', 'HEAD') }
    const df = await handlers['tab.detach']({ repo: ra, folder: abc, sheet: fsheet, label: 'Commit a' })
    ok(path.dirname(df.file) === path.join(abc, '.git-control') && opens().at(-1) === `file open ${df.file} path:${abc}`, 'a folder workspace keeps the tab in the folder', opens().at(-1))
    const fdoc = JSON.parse(fs.readFileSync(df.file, 'utf8'))
    ok(fdoc.repo === ra && fdoc.folder === abc, 'the folder tab file names the repository inside and its folder', JSON.stringify(fdoc))
    ok((await handlers['tab.touch']({ repo: fdoc.repo, folder: fdoc.folder, key: fdoc.key })).touched, 'a folder tab marks its file as used through the folder')
    ok(!fs.existsSync(path.join(abc, '.git')) && fs.readFileSync(path.join(ra, '.git', 'info', 'exclude'), 'utf8') === excludeA, 'no Git command changes the folder or the repository')
    if (process.platform !== 'win32') {
      const abl = path.join(W, 'ABL')
      fs.mkdirSync(abl)
      g(abl, 'init', 'A')
      fs.symlinkSync(out, path.join(abl, '.git-control'))
      await refuses('a folder workspace with a .git-control link', path.join(abl, 'A'), { folder: abl, sheet: fsheet })
    }

    // cleanup (R9-S1, R9-S2)
    const rc = fresh('tabs-clean')
    const cd = path.join(rc, '.git-control')
    fs.mkdirSync(cd)
    const mk = (n, ms) => (fs.writeFileSync(path.join(cd, n), '{}'), age(path.join(cd, n), ms), path.join(cd, n))
    const old = mk('old 0000000001.gitgraph', 7 * DAY + 3600e3)
    const mid = mk('mid 0000000002.gitgraph', 7 * DAY - 3600e3)
    const day = mk('day 0000000003.gitgraph', DAY)
    const other = mk('notes.txt', 30 * DAY)
    const outFile = path.join(out, 'target.gitgraph')
    fs.writeFileSync(outFile, 't')
    if (process.platform !== 'win32') {
      fs.symlinkSync(outFile, path.join(cd, 'old.gitgraph'))
      fs.lutimesSync(path.join(cd, 'old.gitgraph'), new Date(Date.now() - 30 * DAY), new Date(Date.now() - 30 * DAY))
    }
    const csheet = { kind: 'commit', hash: g(rc, 'rev-parse', 'HEAD') }
    const dc = await handlers['tab.detach']({ repo: rc, sheet: csheet, label: 'Commit c' })
    for (let i = 0; i < 100 && fs.existsSync(old); i++) await new Promise((r) => setTimeout(r, 20)) // tidied after the tab opens
    ok(!fs.existsSync(old) && fs.existsSync(mid) && fs.existsSync(day) && fs.existsSync(dc.file) && fs.existsSync(other), 'detach removes only tab files unused over 7 days (R9-S1)', JSON.stringify(fs.readdirSync(cd)))
    ok(fs.existsSync(outFile), 'an old link in the tab folder is not followed')
    const bad = mk('bad 0000000004.gitgraph', 30 * DAY)
    const gone = mk('gone 0000000005.gitgraph', 30 * DAY)
    const pr = await fsx.prune(cd, '.gitgraph', 7 * DAY, dc.file, (p) => {
      if (p === bad) throw new Error('busy')
      return fsx.rm(p)
    })
    ok(fs.existsSync(bad) && !fs.existsSync(gone) && pr.failed.includes(bad) && pr.removed.includes(gone), 'prune skips a file it cannot delete', JSON.stringify(pr))
    const rm = fsx.rm
    fsx.rm = async (p, o) => {
      if (p === bad) throw new Error('busy')
      return rm(p, o)
    }
    let dbad
    try {
      dbad = await handlers['tab.detach']({ repo: rc, sheet: { kind: 'commit', hash: 'f'.repeat(40) }, label: 'Commit f' }).then((x) => x, (e) => e)
      await new Promise((r) => setTimeout(r, 400)) // the tidying runs after the tab opens: let it meet the busy file
    } finally {
      fsx.rm = rm
    }
    ok(dbad?.opened && fs.existsSync(dbad.file) && fs.existsSync(bad), 'a failed cleanup does not block the detach (R9-S2)', dbad?.message || JSON.stringify(dbad))
    age(dc.file, 9 * DAY)
    const t1 = await handlers['tab.touch']({ repo: rc, key: worker.tabKey(rc, csheet) })
    ok(t1.touched && Date.now() - fs.statSync(dc.file).mtimeMs < 60e3, 'tab.touch marks the file as used now', JSON.stringify(t1))
    const t2 = await handlers['tab.touch']({ repo: rc, key: '0123456789' })
    ok(t2.touched === false, 'tab.touch reports an unknown key', JSON.stringify(t2))
    ok(g(rc, 'status', '--porcelain') === '', 'the cleaned folder stays ignored')
  }
} catch (x) {
  fails++
  console.log('CRASH', x.stack)
}
console.log(fails ? `${fails} failed` : 'all passed')
process.exit(fails ? 1 : 0)
