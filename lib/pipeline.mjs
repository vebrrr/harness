// Оркестратор: триаж → выбор модели → исполнитель → проверки → тестер → ревью человека → слияние.
// Повседневные задачи (проект типа desk) идут по короткому пути: агент только читает и готовит результат.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { state, nextId, changed, HOME, appendLog, dropLogs } from './store.mjs';
import { runClaude, RateLimitError, AbortedError, killTree, cleanEnv } from './claude.mjs';
import * as G from './git.mjs';
import { CONFIG } from './config.mjs';

export class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

const active = new Map();       // taskId -> AbortController
let pausedUntil = 0;            // пауза очереди из-за лимита подписки
let claudeStatus = null;        // результат checkClaude()
export const getPausedUntil = () => (pausedUntil > Date.now() ? pausedUntil : 0);
export const setClaudeStatus = (s) => { claudeStatus = s; changed(); kick(); };
export const getClaudeStatus = () => claudeStatus;

export const taskById = (id) => state.tasks.find((t) => t.id === id);
export const projectById = (id) => state.projects.find((p) => p.id === id);

/* ---------- запуски и заметки ---------- */
function startRun(task, role, { model, effort } = {}) {
  const run = { id: nextId('run'), taskId: task.id, role, status: 'running', model: model || null, effort: effort || null,
    startedAt: Date.now(), endedAt: null, usage: null, costUsd: 0, summary: '', details: {} };
  state.runs.push(run); changed();
  return run;
}
function finishRun(run, status, patch = {}) { Object.assign(run, patch, { status, endedAt: Date.now() }); changed(); }
function note(task, text, role = 'system') {
  const t = Date.now();
  state.runs.push({ id: nextId('run'), taskId: task.id, role, status: 'ok', model: null, effort: null,
    startedAt: t, endedAt: t, usage: null, costUsd: 0, summary: text, details: {} });
  changed();
}
function setStatus(task, status, extra = {}) {
  Object.assign(task, extra, { status, updatedAt: Date.now() });
  changed();
}
function needsHuman(task, text) { note(task, text); setStatus(task, 'needs_human'); }

const agent = (run, opts) => runClaude({
  ...opts,
  onLog: (kind, text) => appendLog(run, kind, text),
  onSession: (id) => { run.sessionId = id; },
});

/* ---------- права агентов ---------- */
const SYSTEM = () => `Write all reports, summaries and comments meant for the human in ${CONFIG.language}. Code, identifiers and commit messages stay in English.`;
const GIT_READ = ['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)'];
const GIT_DENY = ['commit', 'push', 'pull', 'fetch', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'branch', 'tag',
  'stash', 'worktree', 'clean', 'restore', 'cherry-pick', 'revert', 'remote', 'config'].map((c) => `Bash(git ${c}:*)`);
const DENY_MISC = ['Bash(pkill:*)', 'Bash(killall:*)', 'Bash(sudo:*)', 'Read(./.env)', 'Read(./.env.*)'];
const READ_TOOLS = 'Read,Glob,Grep';
const DESK_TOOLS = 'Read,Glob,Grep,WebSearch,WebFetch';
const bashRules = (project) => (project.allowedCommands || []).map((c) => (c.includes('(') ? c : `Bash(${c}:*)`));

/* ---------- модель для попытки: эскалация вверх по лестнице ---------- */
function attemptModel(task, attempt) {
  if (task.modelLocked) return { model: task.model, effort: task.effort };
  const ladder = CONFIG.ladder;
  const base = Math.max(0, ladder.indexOf(task.model));
  const idx = Math.min(base + (attempt - 1), ladder.length - 1);
  const effort = idx > base ? (idx === ladder.length - 1 ? 'high' : 'medium') : task.effort;
  return { model: ladder[idx], effort };
}
function applySize(task, size) {
  task.size = size;
  if (!task.modelLocked) { const r = CONFIG.routing[size]; task.model = r.model; task.effort = r.effort; }
  changed();
}

/* ---------- тексты для агентов ---------- */
function brief(task, project) {
  const out = [`# Task #${task.id}: ${task.title}`, '', task.description || '(no description)'];
  if (task.acceptance?.length) out.push('', '## Acceptance criteria', ...task.acceptance.map((c, i) => `${i + 1}. ${c}`));
  if (project.notes) out.push('', '## Project notes', project.notes);
  const comments = state.runs.filter((r) => r.taskId === task.id && r.role === 'pm').slice(-10);
  if (comments.length) out.push('', '## Comments from the owner (newest last)', ...comments.map((c) => `- ${c.summary}`));
  return out.join('\n');
}

const TRIAGE_SCHEMA = { type: 'object', required: ['size', 'rationale', 'acceptance'], properties: {
  size: { enum: ['small', 'medium', 'large'] }, rationale: { type: 'string' },
  acceptance: { type: 'array', items: { type: 'string' } } } };
const EXEC_SCHEMA = { type: 'object', required: ['done', 'summary'], properties: {
  done: { type: 'boolean' }, summary: { type: 'string' }, blockers: { type: 'array', items: { type: 'string' } } } };
const TEST_SCHEMA = { type: 'object', required: ['verdict', 'summary', 'checks'], properties: {
  verdict: { enum: ['pass', 'fail'] }, summary: { type: 'string' },
  checks: { type: 'array', items: { type: 'object', required: ['criterion', 'passed'], properties: {
    criterion: { type: 'string' }, passed: { type: 'boolean' }, note: { type: 'string' } } } },
  issues: { type: 'array', items: { type: 'string' } } } };
const DESK_SCHEMA = { type: 'object', required: ['summary', 'result'], properties: {
  summary: { type: 'string' }, result: { type: 'string' }, followups: { type: 'array', items: { type: 'string' } } } };

const deskDir = () => { const d = path.join(HOME, 'desk'); fs.mkdirSync(d, { recursive: true }); return d; };
const deskCwd = (project) => (project.path && fs.existsSync(project.path) ? project.path : deskDir());

/* ---------- триаж: размер задачи → самая дешёвая подходящая модель ---------- */
async function triage(task, project, signal) {
  const { model, effort } = CONFIG.triage;
  const run = startRun(task, 'triage', { model, effort });
  try {
    const out = await agent(run, {
      cwd: deskCwd(project), model, effort, system: SYSTEM(), tools: READ_TOOLS, allowedTools: READ_TOOLS.split(','),
      permissionMode: 'default', schema: TRIAGE_SCHEMA, signal, timeoutMs: CONFIG.timeoutMin.triage * 60000,
      prompt: `You are the triage step of a task orchestrator. Decide how hard the task is so the cheapest adequate model is used.
small: a localized change or a simple, mechanical job with a clear spec and little judgement.
medium: several files or steps, some judgement; a typical feature, bug fix or analysis.
large: ambiguous or architectural work, risky changes, deep debugging, strategy.
When unsure between two sizes pick the smaller one: the system escalates automatically if the work fails.
Also write 2-6 short, verifiable acceptance criteria (only when the task has none).
Do not explore the project unless the size genuinely cannot be judged from the text.

${brief(task, project)}`,
    });
    const t = out.structured || {};
    const size = ['small', 'medium', 'large'].includes(t.size) ? t.size : 'medium';
    applySize(task, size);
    if (!task.acceptance?.length && t.acceptance?.length) task.acceptance = t.acceptance.slice(0, 8);
    finishRun(run, 'ok', { summary: `Размер: ${size}. ${t.rationale || ''}`.trim(), usage: out.usage, costUsd: out.costUsd,
      details: { size, acceptance: t.acceptance || [] } });
  } catch (e) {
    if (e instanceof AbortedError || e instanceof RateLimitError) {
      finishRun(run, e instanceof AbortedError ? 'stopped' : 'error', { summary: e.message });
      throw e;
    }
    finishRun(run, 'error', { summary: `Триаж не удался: ${e.message}. Взят размер medium.` });
    applySize(task, 'medium');
  }
}

/* ---------- обязательные проверки: команды без токенов ---------- */
function runShell(cmd, cwd, timeoutMs, signal, onLine) {
  return new Promise((resolve) => {
    const child = spawn(cmd, { shell: true, cwd, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', windowsHide: true });
    let tail = '', timedOut = false, aborted = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onAbort = () => { aborted = true; killTree(child); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const feed = (d) => { const s = d.toString(); tail = (tail + s).slice(-8000); s.split('\n').filter(Boolean).forEach((l) => onLine?.(l)); };
    child.stdout.on('data', feed); child.stderr.on('data', feed);
    const done = (code) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ code, tail, timedOut, aborted }); };
    child.on('error', (e) => { tail += e.message; done(127); });
    child.on('close', (code) => done(code ?? 1));
  });
}

async function runChecks(task, project, dir, signal) {
  const run = startRun(task, 'checks');
  const results = [];
  for (const cmd of project.checks) {
    appendLog(run, 'tool', `$ ${cmd}`);
    const t0 = Date.now();
    const r = await runShell(cmd, dir, CONFIG.timeoutMin.check * 60000, signal, (l) => appendLog(run, 'info', l));
    if (r.aborted) { finishRun(run, 'stopped', { summary: 'Остановлено' }); throw new AbortedError(); }
    const ok = r.code === 0 && !r.timedOut;
    results.push({ cmd, code: r.code, ms: Date.now() - t0, ok });
    if (!ok) {
      const why = r.timedOut ? 'превышено время' : `код ${r.code}`;
      finishRun(run, 'fail', { summary: `Не прошла: ${cmd} (${why})`, details: { commands: results, tail: r.tail } });
      return { ok: false, cmd, code: r.code, tail: r.tail };
    }
  }
  finishRun(run, 'ok', { summary: `Прошли все проверки (${results.length})`, details: { commands: results } });
  return { ok: true };
}

/* ---------- код: worktree → исполнитель → проверки → тестер ---------- */
async function runCodeTask(task, project, signal) {
  const { dir } = await G.prepareWorktree(project, task);
  const bash = bashRules(project);
  for (;;) {
    if (task.attempts >= CONFIG.maxAttempts)
      return needsHuman(task, `Достигнут лимит попыток (${CONFIG.maxAttempts}). Последняя причина: ${task.feedback || 'не указана'}`);
    task.attempts += 1;
    setStatus(task, 'in_progress');
    const { model, effort } = attemptModel(task, task.attempts);

    // 1. исполнитель
    const er = startRun(task, 'executor', { model, effort });
    let out;
    try {
      out = await agent(er, {
        cwd: dir, model, effort, system: SYSTEM(), schema: EXEC_SCHEMA, signal,
        permissionMode: project.permissionMode || 'acceptEdits',
        allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', ...bash, ...GIT_READ],
        disallowedTools: [...GIT_DENY, ...DENY_MISC], timeoutMs: CONFIG.timeoutMin.executor * 60000,
        prompt: `${brief(task, project)}

## How to work
You are in an isolated git worktree (branch task/${task.id}) of project "${project.name}". Implement the task so that every acceptance criterion holds.
- Do not run git commands that change branches or history (commit, merge, reset, checkout, branch...). The system commits your changes.
- Never read, print or copy secrets (.env files, keys, tokens). Stay inside this folder.
- Run the project's own checks and tests if they exist.
- If you cannot finish, return done=false and list the blockers.${task.feedback ? `\n\n## Why the previous attempt was rejected\n${task.feedback}\nFix exactly these problems.` : ''}`,
      });
    } catch (e) {
      finishRun(er, e instanceof AbortedError ? 'stopped' : 'error', { summary: e.message });
      if (e instanceof RateLimitError) task.attempts -= 1;
      throw e;
    }
    const s = out.structured || {};
    finishRun(er, s.done === false ? 'fail' : 'ok', { summary: s.summary || out.result.slice(0, 2000), usage: out.usage,
      costUsd: out.costUsd, details: { blockers: s.blockers || [] } });
    if (s.done === false)
      return needsHuman(task, `Исполнитель не смог завершить задачу: ${(s.blockers || []).join('; ') || 'причина не указана'}`);

    await G.commitAll(dir, `Task #${task.id}: ${task.title} (attempt ${task.attempts})`);
    const files = await G.changedFiles(dir, project.baseBranch);
    er.details.changedFiles = files; changed();
    if (!files.length) { task.feedback = 'The executor made no changes to the code. Make the actual changes the task requires.'; continue; }

    // 2. проверки (без токенов)
    if (project.checks?.length) {
      const r = await runChecks(task, project, dir, signal);
      if (!r.ok) { task.feedback = `Required check failed: ${r.cmd} (exit ${r.code})\n${r.tail.slice(-3000)}`; continue; }
    }

    // 3. независимый тестер (не может править файлы)
    if (project.tester !== false && !task.skipTester) {
      setStatus(task, 'testing');
      const tr = startRun(task, 'tester', { model, effort });
      let tout;
      try {
        const diff = await G.diffText(dir, project.baseBranch);
        tout = await agent(tr, {
          cwd: dir, model, effort, system: SYSTEM(), schema: TEST_SCHEMA, signal, tools: 'Read,Glob,Grep,Bash',
          permissionMode: 'default', allowedTools: ['Read', 'Glob', 'Grep', ...bash, ...GIT_READ],
          disallowedTools: [...GIT_DENY, ...DENY_MISC], timeoutMs: CONFIG.timeoutMin.tester * 60000,
          prompt: `You are the independent tester. Verify the work against the acceptance criteria. You cannot edit files.

${brief(task, project)}

## Changes (git diff against ${project.baseBranch})
${diff}

## What the executor reported
${s.summary || '(nothing)'}

Verify each criterion by reading the code and by running the project's checks or the app where possible. Be strict: a criterion you cannot confirm fails. Set verdict=pass only when every criterion passes.`,
        });
      } catch (e) {
        finishRun(tr, e instanceof AbortedError ? 'stopped' : 'error', { summary: e.message });
        throw e;
      }
      await G.discardChanges(dir);   // тестер не оставляет следов
      const t = tout.structured || { verdict: 'fail', summary: tout.result.slice(0, 1500), checks: [], issues: ['Тестер не вернул структурированный ответ'] };
      const pass = t.verdict === 'pass' && (t.checks || []).every((c) => c.passed);
      finishRun(tr, pass ? 'ok' : 'fail', { summary: t.summary, usage: tout.usage, costUsd: tout.costUsd,
        details: { verdict: t.verdict, checks: t.checks || [], issues: t.issues || [] }, commitSha: await G.headSha(dir) });
      if (!pass) {
        const failed = (t.checks || []).filter((c) => !c.passed).map((c) => `- ${c.criterion}: ${c.note || ''}`);
        task.feedback = `The tester rejected the work: ${t.summary}\n${failed.join('\n')}\n${(t.issues || []).map((i) => `- ${i}`).join('\n')}`;
        continue;
      }
    }

    task.verifiedSha = await G.headSha(dir);
    task.feedback = '';
    return setStatus(task, 'review');
  }
}

/* ---------- повседневные задачи: без git, только чтение ---------- */
async function runDeskTask(task, project, signal) {
  task.attempts += 1;
  setStatus(task, 'in_progress');
  const { model, effort } = attemptModel(task, 1);
  const run = startRun(task, 'desk', { model, effort });
  let out;
  try {
    out = await agent(run, {
      cwd: deskCwd(project), model, effort, system: SYSTEM(), schema: DESK_SCHEMA, signal, tools: DESK_TOOLS,
      allowedTools: DESK_TOOLS.split(','), permissionMode: 'default', timeoutMs: CONFIG.timeoutMin.desk * 60000,
      prompt: `${brief(task, project)}

## How to work
This is a non-code task for the human owner. You only have read-only tools: files in the working folder, web search and web fetch. Produce the deliverable (analysis, draft, plan, checklist) as markdown in "result".
You cannot send messages or change accounts, campaigns, budgets or files, and you must never claim that you did. Put concrete next actions for the human into "followups".
Be concise and specific. Use real data you can read and say clearly what is an assumption.`,
    });
  } catch (e) {
    finishRun(run, e instanceof AbortedError ? 'stopped' : 'error', { summary: e.message });
    if (e instanceof RateLimitError) task.attempts -= 1;
    throw e;
  }
  const s = out.structured || { summary: out.result.slice(0, 300), result: out.result, followups: [] };
  finishRun(run, 'ok', { summary: s.summary, usage: out.usage, costUsd: out.costUsd,
    details: { result: s.result, followups: s.followups || [] } });
  setStatus(task, 'review');
}

/* ---------- запуск задачи и планировщик ---------- */
async function execute(task, project) {
  const ctl = new AbortController();
  active.set(task.id, ctl);
  try {
    if (!task.size && !task.modelLocked) await triage(task, project, ctl.signal);
    else if (!task.size) applySize(task, 'medium');
    if (project.kind === 'code') await runCodeTask(task, project, ctl.signal);
    else await runDeskTask(task, project, ctl.signal);
  } catch (e) {
    if (e instanceof AbortedError) { note(task, 'Остановлено вручную.'); setStatus(task, 'backlog'); }
    else if (e instanceof RateLimitError) {
      pausedUntil = e.resetsAt && e.resetsAt > Date.now() ? e.resetsAt : Date.now() + 15 * 60000;
      note(task, `Лимит подписки исчерпан. Очередь на паузе до ${new Date(pausedUntil).toLocaleTimeString('ru-RU')}; задача вернётся в очередь.`);
      setStatus(task, 'ready');
    } else needsHuman(task, `Ошибка: ${e.message}`);
  } finally {
    active.delete(task.id);
    kick();
  }
}

let kickTimer = null;
export function kick() { clearTimeout(kickTimer); kickTimer = setTimeout(tick, 300); }
function tick() {
  if (Date.now() < pausedUntil) return;
  if (claudeStatus && !claudeStatus.ok) return;
  const ready = state.tasks.filter((t) => t.status === 'ready' && !active.has(t.id)).sort((a, b) => a.id - b.id);
  for (const t of ready) {
    if (active.size >= CONFIG.maxParallel) break;
    const p = projectById(t.projectId);
    if (!p) continue;
    // в одном git-проекте задачи идут по одной: так не будет конфликтов слияния
    if (p.kind === 'code' && [...active.keys()].some((id) => taskById(id)?.projectId === p.id)) continue;
    setStatus(t, 'in_progress', { workStartedAt: t.workStartedAt || Date.now() });
    execute(t, p);
  }
}

/** После перезапуска сервера: оборванные запуски помечаются ошибкой, задачи возвращаются в очередь. */
export function recover() {
  for (const r of state.runs) if (r.status === 'running') { r.status = 'error'; r.endedAt = Date.now(); r.summary = 'Прервано перезапуском сервера'; }
  for (const t of state.tasks) if (t.status === 'in_progress' || t.status === 'testing') t.status = 'ready';
  changed();
  setInterval(tick, 15000).unref();
  kick();
}

/* ---------- действия человека ---------- */
const need = (task, ...statuses) => { if (!statuses.includes(task.status)) throw new HttpError(409, `Нельзя из статуса «${task.status}»`); };
const asList = (v) => (Array.isArray(v) ? v : String(v || '').split('\n')).map((s) => String(s).trim()).filter(Boolean);

export function createTask(body) {
  const project = projectById(Number(body.projectId));
  if (!project) throw new HttpError(400, 'Выбери проект');
  const title = String(body.title || '').trim();
  if (!title) throw new HttpError(400, 'Нужен заголовок задачи');
  const now = Date.now();
  const task = { id: nextId('task'), projectId: project.id, title, description: String(body.description || '').trim(),
    acceptance: asList(body.acceptance), size: null, model: null, effort: null, modelLocked: false, skipTester: false,
    status: 'backlog', attempts: 0, feedback: '', verifiedSha: null, merged: false, createdAt: now, updatedAt: now,
    workStartedAt: null, doneAt: null };
  if (['small', 'medium', 'large'].includes(body.size)) applySize(task, body.size);
  if (CONFIG.ladder.includes(body.model)) {
    task.modelLocked = true; task.model = body.model;
    task.effort = Object.values(CONFIG.routing).find((r) => r.model === body.model)?.effort || 'medium';
  }
  state.tasks.push(task);
  if (body.start) task.status = 'ready';
  changed(); kick();
  return task;
}

export function startTask(id) { const t = taskById(id); need(t, 'backlog'); setStatus(t, 'ready'); kick(); }
export function pauseTask(id) { const t = taskById(id); need(t, 'ready'); setStatus(t, 'backlog'); }
export function stopTask(id) {
  const t = taskById(id);
  const ctl = active.get(id);
  if (!ctl) throw new HttpError(409, 'Задача сейчас не выполняется');
  ctl.abort();
  return t;
}
export function commentTask(id, text) {
  const t = taskById(id); const s = String(text || '').trim();
  if (!s) throw new HttpError(400, 'Пустой комментарий');
  note(t, s, 'pm');
}
export function reworkTask(id, text) {
  const t = taskById(id);
  if (t.merged) throw new HttpError(409, 'Задача уже влита. Создай новую.');
  need(t, 'review', 'needs_human', 'done');
  if (String(text || '').trim()) note(t, String(text).trim(), 'pm');
  setStatus(t, 'ready', { attempts: 0, feedback: '', verifiedSha: null, doneAt: null });
  kick();
}
export function escalateTask(id) {
  const t = taskById(id);
  need(t, 'review', 'needs_human');
  const i = CONFIG.ladder.indexOf(t.model);
  const next = CONFIG.ladder[Math.min(i + 1, CONFIG.ladder.length - 1)];
  const effort = next === CONFIG.ladder.at(-1) ? 'high' : 'medium';
  note(t, `Модель повышена: ${t.model} → ${next}.`);
  setStatus(t, 'ready', { model: next, effort, modelLocked: true, attempts: 0, verifiedSha: null });
  kick();
}
export function acceptTask(id) {
  const t = taskById(id); const p = projectById(t.projectId);
  if (p.kind === 'code') throw new HttpError(409, 'Код принимается кнопкой «Влить в ветку»');
  need(t, 'review');
  setStatus(t, 'done', { doneAt: Date.now() });
}
export async function mergeTaskAction(id) {
  const t = taskById(id); const p = projectById(t.projectId);
  if (p.kind !== 'code') throw new HttpError(409, 'Слияние только для кода');
  need(t, 'review');
  const dir = G.worktreeDir(p, t);
  let head;
  try { head = await G.headSha(dir); } catch { throw new HttpError(409, 'Рабочая копия задачи недоступна. Нажми «Доработать».'); }
  if (t.verifiedSha && head !== t.verifiedSha) throw new HttpError(409, 'Ветка изменилась после проверки. Нажми «Доработать».');
  if (await G.hasChanges(dir)) throw new HttpError(409, 'В рабочей копии задачи есть незакоммиченные изменения.');
  const r = await G.mergeTask(p, t);
  if (!r.ok) { note(t, r.error); throw new HttpError(409, r.error); }
  note(t, `Влито в ветку ${p.baseBranch}.`);
  setStatus(t, 'done', { doneAt: Date.now(), merged: true });
}
export async function deleteTask(id) {
  const t = taskById(id);
  if (active.has(id)) throw new HttpError(409, 'Сначала останови задачу');
  const p = projectById(t.projectId);
  if (p?.kind === 'code') { try { await G.dropWorktree(p, t); } catch { /* копии уже нет */ } }
  for (const r of state.runs.filter((x) => x.taskId === id)) dropLogs(r.id);
  state.runs = state.runs.filter((r) => r.taskId !== id);
  state.tasks = state.tasks.filter((x) => x.id !== id);
  changed();
}
