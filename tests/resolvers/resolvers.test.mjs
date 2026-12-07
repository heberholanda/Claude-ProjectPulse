// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePath, normalizePathInfo, isSystemPath } from '../../src/resolvers/paths.mjs';
import { ProjectResolver, mergeProjects, sanitizeRemote } from '../../src/resolvers/project-resolver.mjs';
import { resolveAgent } from '../../src/resolvers/agent-resolver.mjs';

const WIN = process.platform === 'win32';
const HOME = 'C:/Users/Tester';

/** In-memory FS. dirs: string[]; files: Record<path, content>. Keys compared case-insensitively. */
function vfs(dirs, files = {}) {
  const k = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const D = new Set(); const F = new Map();
  for (const d of dirs) { let c = ''; for (const part of d.replace(/\\/g, '/').split('/')) { c = c ? c + '/' + part : part; D.add(k(c)); } }
  for (const [p, v] of Object.entries(files)) F.set(k(p), v);
  return { isDir: (p) => D.has(k(p)), isFile: (p) => F.has(k(p)), readText: (p) => F.get(k(p)) ?? null };
}
const mk = (fsAdapter) => new ProjectResolver({ fsAdapter, home: HOME });

const CFG = '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://user:ghp_secret@github.com/acme/app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n';
const repoFs = () => vfs(
  ['D:/Work/My Repo/.git', 'D:/Work/My Repo/src/deep/er', 'D:/Work/My Repo/.git/worktrees/wt1', 'D:/Work/My Repo/.git/worktrees/wt2', 'D:/Wt/feat-a', 'D:/Wt/feat-b'],
  {
    'D:/Work/My Repo/.git/HEAD': 'ref: refs/heads/main\n',
    'D:/Work/My Repo/.git/config': CFG,
    'D:/Wt/feat-a/.git': 'gitdir: D:/Work/My Repo/.git/worktrees/wt1\n',
    'D:/Work/My Repo/.git/worktrees/wt1/commondir': '../..\n',
    'D:/Work/My Repo/.git/worktrees/wt1/HEAD': 'ref: refs/heads/feat/a\n',
    'D:/Wt/feat-b/.git': 'gitdir: D:\\Work\\My Repo\\.git\\worktrees\\wt2\n',
    'D:/Work/My Repo/.git/worktrees/wt2/commondir': '../..',
    'D:/Work/My Repo/.git/worktrees/wt2/HEAD': '0123456789abcdef0123456789abcdef01234567\n',
  });

test('normalizePath: format and displayPath', () => {
  const i = normalizePathInfo('\\\\?\\C:\\Users\\Tester\\My Proj\\');
  assert.equal(i.displayPath, 'C:/Users/Tester/My Proj');
  assert.equal(i.path, WIN ? 'c:/users/tester/my proj' : 'C:/Users/Tester/My Proj');
  assert.equal(normalizePath('C:\\a/b\\\\c\\..\\d', { caseInsensitive: true }), 'c:/a/b/d');
  assert.equal(normalizePath('c:\\', { caseInsensitive: true }), 'c:/');
  assert.equal(normalizePath('/tmp/x/', { caseInsensitive: false }), '/tmp/x');
});

test('normalizePath: case-insensitive only on win32', () => {
  const a = normalizePath('C:\\Work\\Repo'); const b = normalizePath('c:/WORK/repo');
  if (WIN) assert.equal(a, b); else assert.notEqual(a, b);
});

test('isSystemPath', () => {
  const o = { home: HOME };
  for (const p of ['C:\\', 'C:/Windows/System32', 'C:\\WINDOWS\\system32', HOME, 'C:\\Users\\Tester\\AppData\\Local\\Temp\\x',
    'C:\\Users\\Tester\\AppData\\Roaming\\Claude\\scratch-workspaces\\abc', '/tmp', '/tmp/foo', '/', '/usr/lib']) {
    assert.ok(isSystemPath(p, o), p);
  }
  for (const p of ['C:\\Users\\Tester\\Documents\\proj', 'D:\\Work\\Repo', '/work/repo']) assert.ok(!isSystemPath(p, o), p);
});

test('simple repo + sanitized remote + branch', () => {
  const r = mk(repoFs()).resolve('D:\\Work\\My Repo');
  assert.equal(r.kind, 'repo'); assert.equal(r.name, 'My Repo'); assert.equal(r.isWorktree, false);
  assert.equal(r.gitRemote, 'https://github.com/acme/app.git');
  assert.equal(r.branch, 'main'); assert.equal(r.exists, true);
  assert.match(r.id, /^[0-9a-f]{40}$/);
});

test('deep subfolder collapses into the repo', () => {
  const rs = mk(repoFs());
  assert.equal(rs.resolve('D:/Work/My Repo/src/deep/er').id, rs.resolve('D:/Work/My Repo').id);
});

test('worktrees: .git file + commondir; two worktrees = same id; main repo name', () => {
  const rs = mk(repoFs());
  const main = rs.resolve('D:/Work/My Repo'); const a = rs.resolve('D:/Wt/feat-a'); const b = rs.resolve('D:/Wt/feat-b');
  assert.equal(a.id, main.id); assert.equal(b.id, main.id);
  assert.equal(a.isWorktree, true); assert.equal(a.name, 'My Repo'); assert.equal(a.branch, 'feat/a');
  assert.equal(b.branch, '0123456'); // HEAD detached
  assert.equal(a.gitRemote, 'https://github.com/acme/app.git');
  const merged = mergeProjects([
    { ...main, ts: '2026-01-02T00:00:00Z' }, { ...a, ts: '2026-01-01T00:00:00Z' }, { ...b, ts: '2026-01-03T00:00:00Z' }, { ...a, ts: '2026-01-01T12:00:00Z' },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].rootPaths.length, 3);
  assert.deepEqual(merged[0].branches.sort(), ['0123456', 'feat/a', 'main']);
  assert.equal(merged[0].firstActivityTs, '2026-01-01T00:00:00Z');
  assert.equal(merged[0].lastActivityTs, '2026-01-03T00:00:00Z');
});

test('detached HEAD in the main repo', () => {
  const f = vfs(['D:/w/r/.git'], { 'D:/w/r/.git/HEAD': 'abcdef1234567890abcdef1234567890abcdef12\n' });
  assert.equal(mk(f).resolve('D:/w/r').branch, 'abcdef1');
});

test('submodule is attributed to the parent repo', () => {
  const f = vfs(['D:/P/.git', 'D:/P/libs/sub', 'D:/P/.git/modules/sub'], {
    'D:/P/.git/HEAD': 'ref: refs/heads/dev', 'D:/P/libs/sub/.git': 'gitdir: ../../.git/modules/sub',
    'D:/P/.git/modules/sub/HEAD': 'ref: refs/heads/x',
  });
  const rs = mk(f);
  assert.equal(rs.resolve('D:/P/libs/sub/src').id, rs.resolve('D:/P').id);
  assert.equal(rs.resolve('D:/P/libs/sub').name, 'P');
});

test('folder without git = folder; nonexistent cwd does not throw', () => {
  const f = vfs(['D:/Loose/stuff']);
  const rs = mk(f);
  const a = rs.resolve('D:/Loose/stuff');
  assert.equal(a.kind, 'folder'); assert.equal(a.name, 'stuff'); assert.equal(a.exists, true);
  const g = rs.resolve('D:/Gone/deleted/dir');
  assert.equal(g.kind, 'folder'); assert.equal(g.exists, false); assert.equal(g.name, 'dir');
});

test('nonexistent cwd inside an existing repo climbs up to the repo', () => {
  const rs = mk(repoFs());
  const r = rs.resolve('D:/Work/My Repo/removed/sub');
  assert.equal(r.kind, 'repo'); assert.equal(r.exists, false);
  assert.equal(r.id, rs.resolve('D:/Work/My Repo').id);
});

test('HOME, windows and scratch = system (fixed ids by prefix)', () => {
  const rs = mk(vfs([]));
  const h = rs.resolve('C:\\Users\\Tester'); const w = rs.resolve('C:\\Windows\\system32'); const w2 = rs.resolve('C:\\WINDOWS');
  const s = rs.resolve('C:\\Users\\Tester\\AppData\\Roaming\\Claude\\scratch-workspaces\\x1');
  const s2 = rs.resolve('C:\\Users\\Tester\\AppData\\Roaming\\Claude\\scratch-workspaces\\x2');
  for (const x of [h, w, s]) assert.equal(x.kind, 'system');
  assert.equal(w.id, w2.id); assert.equal(s.id, s2.id); assert.notEqual(h.id, w.id);
});

test('HOME with .git is not adopted as a repo', () => {
  const f = vfs(['C:/Users/Tester/.git', 'C:/Users/Tester/Docs'], { 'C:/Users/Tester/.git/HEAD': 'ref: refs/heads/m' });
  assert.equal(mk(f).resolve('C:/Users/Tester/Docs').kind, 'folder');
});

test('Windows paths: spaces, mixed slashes and upper case', () => {
  const rs = mk(repoFs());
  const a = rs.resolve('D:\\Work\\My Repo'); const b = rs.resolve('d:/WORK\\my repo/');
  if (WIN) assert.equal(a.id, b.id);
  // via the repo (commondir) the id comes from the normalized .git path
  const f = vfs(['D:/Loose/My Dir']); const r2 = mk(f);
  const x = r2.resolve('D:\\Loose\\My Dir'); const y = r2.resolve('d:/loose/MY DIR/');
  if (WIN) assert.equal(x.id, y.id); else assert.notEqual(x.id, y.id);
  assert.equal(r2.resolve('D:\\Loose/My Dir').id, x.id);
});

test('sanitizeRemote', () => {
  assert.equal(sanitizeRemote('https://u:t@host.com/a/b.git'), 'https://host.com/a/b.git');
  assert.equal(sanitizeRemote('ssh://git@host.com/a.git'), 'ssh://host.com/a.git');
  assert.equal(sanitizeRemote('git@host.com:a/b.git'), 'git@host.com:a/b.git');
});

test('resolveAgent', () => {
  assert.deepEqual(resolveAgent({ sessionId: 's1', kind: 'main' }), { id: 'main:s1', sessionId: 's1', role: 'main' });
  assert.deepEqual(resolveAgent({ sessionId: 's1', kind: 'subagent', agentId: 'a9', subagentType: 'Explore' }),
    { id: 'sub:s1:a9', sessionId: 's1', role: 'subagent', type: 'Explore' });
  assert.equal(resolveAgent({ sessionId: 's1', kind: 'subagent', agentId: 'a9' }).type, undefined);
});

test('real FS: nonexistent path (never touches system folders)', () => {
  // Uses the real FS only to check the default adapter on a nonexistent path.
  const r = new ProjectResolver({ home: HOME }).resolve('Z:/definitely/not/here');
  assert.equal(r.kind, 'folder'); assert.equal(r.exists, false);
});
