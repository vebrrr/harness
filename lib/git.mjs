// Git-операции. Всё, что меняет ветки и историю, делает система, а не агенты.
import { execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { HOME } from './store.mjs';

export function git(cwd, args, { timeout = 120000, allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err && !allowFail) {
        const e = new Error(`git ${args.slice(0, 3).join(' ')}: ${String(stderr || err.message).trim().slice(0, 800)}`);
        return reject(e);
      }
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const locks = new Map();
/** Операции над одним репозиторием идут строго по очереди. */
export function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => fn());
  locks.set(key, run.catch(() => {}));
  return run;
}

const IDENT = ['-c', 'user.name=Harness', '-c', 'user.email=harness@localhost'];
export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';

export async function isRepo(p) { return (await git(p, ['rev-parse', '--is-inside-work-tree'], { allowFail: true })).stdout.trim() === 'true'; }
export async function hasCommits(p) { return (await git(p, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFail: true })).code === 0; }
export async function currentBranch(p) { return (await git(p, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim(); }
export async function headSha(p) { return (await git(p, ['rev-parse', 'HEAD'])).stdout.trim(); }
export async function hasChanges(p) { return (await git(p, ['status', '--porcelain'])).stdout.trim() !== ''; }
export async function dirtyTracked(p) { return (await git(p, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim() !== ''; }

export const worktreeDir = (project, task) =>
  path.join(HOME, 'worktrees', `${slug(project.name)}-${project.id}`, `task-${task.id}`);

export function prepareWorktree(project, task) {
  const dir = worktreeDir(project, task);
  const branch = `task/${task.id}`;
  return withLock(project.path, async () => {
    await git(project.path, ['worktree', 'prune']);
    if (fs.existsSync(dir)) return { dir, branch };
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const exists = (await git(project.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true })).code === 0;
    if (exists) await git(project.path, ['worktree', 'add', dir, branch]);
    else await git(project.path, ['worktree', 'add', '-b', branch, dir, project.baseBranch]);
    return { dir, branch };
  });
}

export async function commitAll(dir, message) {
  await git(dir, ['add', '-A']);
  const changed = (await git(dir, ['diff', '--cached', '--quiet'], { allowFail: true })).code !== 0;
  if (changed) await git(dir, [...IDENT, 'commit', '--no-verify', '-m', message]);
  return { changed, sha: await headSha(dir) };
}

export async function discardChanges(dir) {
  await git(dir, ['reset', '--hard']);
  await git(dir, ['clean', '-fd']);
}

export async function changedFiles(dir, base) {
  return (await git(dir, ['diff', '--name-only', `${base}...HEAD`], { allowFail: true })).stdout.split('\n').filter(Boolean);
}

export async function diffText(dir, base, max = 60000) {
  const stat = (await git(dir, ['diff', '--stat', `${base}...HEAD`], { allowFail: true })).stdout;
  const full = (await git(dir, ['diff', `${base}...HEAD`], { allowFail: true })).stdout;
  return stat + '\n' + (full.length > max ? full.slice(0, max) + '\n…(diff обрезан)' : full);
}

export function dropWorktree(project, task) {
  const dir = worktreeDir(project, task);
  return withLock(project.path, async () => {
    await git(project.path, ['worktree', 'remove', '--force', dir], { allowFail: true });
    await git(project.path, ['worktree', 'prune'], { allowFail: true });
  });
}

/** Слияние ветки задачи в базовую ветку проекта (только по кнопке человека). */
export function mergeTask(project, task) {
  const branch = `task/${task.id}`;
  return withLock(project.path, async () => {
    const cur = await currentBranch(project.path);
    if (cur !== project.baseBranch)
      return { ok: false, error: `В папке проекта сейчас ветка «${cur}», а базовая — «${project.baseBranch}». Переключись на базовую и повтори.` };
    if (await dirtyTracked(project.path))
      return { ok: false, error: 'В папке проекта есть незакоммиченные изменения. Закоммить или убери их и повтори.' };
    const dry = await git(project.path, ['merge-tree', '--write-tree', '--name-only', project.baseBranch, branch], { allowFail: true });
    if (dry.code === 1)
      return { ok: false, conflict: true, error: 'Конфликт слияния в файлах: ' + dry.stdout.split('\n').slice(1).filter(Boolean).join(', ') };
    try {
      await git(project.path, [...IDENT, 'merge', '--no-ff', '-m', `Task #${task.id}: ${String(task.title).replace(/\s+/g, ' ')}`, branch]);
    } catch (e) {
      await git(project.path, ['merge', '--abort'], { allowFail: true });
      return { ok: false, conflict: true, error: e.message };
    }
    await git(project.path, ['worktree', 'remove', '--force', worktreeDir(project, task)], { allowFail: true });
    await git(project.path, ['worktree', 'prune'], { allowFail: true });
    return { ok: true };
  });
}
