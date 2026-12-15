// Локальный сервер доски. Слушает только 127.0.0.1, без входа по паролю.
// Изменяющие запросы принимаются только со страницы самой доски (Sec-Fetch-Site: same-origin),
// поэтому агент не сможет управлять доской через curl.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { state, nextId, changed, bus, readLogs, HOME } from './lib/store.mjs';
import { CONFIG } from './lib/config.mjs';
import { AUTH_MODE, checkClaude } from './lib/claude.mjs';
import * as G from './lib/git.mjs';
import * as P from './lib/pipeline.mjs';
import * as C from './lib/chat.mjs';

const PORT = Number(process.env.HARNESS_PORT || 4317);
const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');
const { HttpError } = P;

/* ---------- данные для доски ---------- */
const sumUsage = (runs) => runs.reduce((a, r) => {
  if (r.usage) { a.input += r.usage.input; a.output += r.usage.output; a.cacheRead += r.usage.cacheRead; a.cacheWrite += r.usage.cacheWrite; }
  a.costUsd += r.costUsd || 0; return a;
}, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });

function boardPayload() {
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const byModel = {};
  for (const r of state.runs) {
    if (!r.model || r.startedAt < startOfDay.getTime()) continue;
    const u = sumUsage([r]);
    const m = (byModel[r.model] ||= { runs: 0, tokens: 0, costUsd: 0 });
    m.runs += 1; m.tokens += u.input + u.output + u.cacheWrite; m.costUsd += u.costUsd;
  }
  const tasks = state.tasks.map((t) => {
    const runs = state.runs.filter((r) => r.taskId === t.id);
    const agentRuns = runs.filter((r) => !['pm', 'system'].includes(r.role));
    const last = agentRuns.at(-1) || null;
    const running = runs.find((r) => r.status === 'running') || null;
    return { ...t, usage: sumUsage(runs),
      last: last && { role: last.role, status: last.status, summary: String(last.summary || '').slice(0, 240) },
      running: running && { id: running.id, role: running.role, model: running.model } };
  });
  return { projects: state.projects, tasks, byModel, auth: AUTH_MODE, pausedUntil: P.getPausedUntil(),
    claude: P.getClaudeStatus(), settings: { maxParallel: CONFIG.maxParallel, maxAttempts: CONFIG.maxAttempts, routing: CONFIG.routing, ladder: CONFIG.ladder } };
}

/* ---------- проекты ---------- */
const lines = (v) => (Array.isArray(v) ? v : String(v || '').split('\n')).map((s) => String(s).trim()).filter(Boolean);
async function buildProject(body, existing) {
  const name = String(body.name || '').trim();
  if (!name) throw new HttpError(400, 'Нужно название проекта');
  const kind = body.kind === 'desk' ? 'desk' : 'code';
  let projectPath = String(body.path || '').trim();
  if (projectPath) {
    projectPath = path.resolve(projectPath);
    if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) throw new HttpError(400, 'Папка не найдена: ' + projectPath);
  }
  let baseBranch = '';
  if (kind === 'code') {
    if (!projectPath) throw new HttpError(400, 'Для проекта с кодом нужна папка репозитория');
    if (!(await G.isRepo(projectPath))) throw new HttpError(400, 'Это не git-репозиторий');
    if (!(await G.hasCommits(projectPath))) throw new HttpError(400, 'В репозитории ещё нет ни одного коммита');
    baseBranch = String(body.baseBranch || '').trim() || await G.currentBranch(projectPath);
    if (state.projects.some((p) => p.kind === 'code' && p.path === projectPath && p.id !== existing?.id))
      throw new HttpError(400, 'Этот репозиторий уже добавлен');
  }
  const mode = ['acceptEdits', 'bypassPermissions'].includes(body.permissionMode) ? body.permissionMode : 'acceptEdits';
  return { name, kind, path: projectPath, baseBranch, notes: String(body.notes || '').trim(),
    checks: lines(body.checks), allowedCommands: lines(body.allowedCommands), tester: body.tester !== false, permissionMode: mode };
}

/* ---------- маршруты ---------- */
const json = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); };
async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 1e6) throw new HttpError(413, 'Слишком большой запрос'); chunks.push(c); }
  try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw new HttpError(400, 'Некорректный JSON'); }
}
const getTask = (id) => { const t = P.taskById(Number(id)); if (!t) throw new HttpError(404, 'Задача не найдена'); return t; };

async function route(req, res, url) {
  const m = (re) => url.pathname.match(re);
  const method = req.method;
  let x;

  if (method === 'GET' && url.pathname === '/api/board') return json(res, 200, boardPayload());
  if (method === 'GET' && (x = m(/^\/api\/tasks\/(\d+)$/))) {
    const t = getTask(x[1]);
    return json(res, 200, { task: t, project: P.projectById(t.projectId), runs: state.runs.filter((r) => r.taskId === t.id) });
  }
  if (method === 'GET' && (x = m(/^\/api\/runs\/(\d+)\/logs$/))) return json(res, 200, readLogs(Number(x[1])));

  if (method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    bus.on('event', send);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { bus.off('event', send); clearInterval(ping); });
    return;
  }

  /* ниже — только изменяющие запросы */
  if (method === 'POST' && url.pathname === '/api/projects') {
    const p = { id: nextId('project'), ...(await buildProject(await readBody(req))) };
    state.projects.push(p); changed(); return json(res, 200, p);
  }
  if (method === 'PUT' && (x = m(/^\/api\/projects\/(\d+)$/))) {
    const p = P.projectById(Number(x[1])); if (!p) throw new HttpError(404, 'Проект не найден');
    Object.assign(p, await buildProject(await readBody(req), p)); changed(); return json(res, 200, p);
  }
  if (method === 'DELETE' && (x = m(/^\/api\/projects\/(\d+)$/))) {
    const id = Number(x[1]);
    if (state.tasks.some((t) => t.projectId === id)) throw new HttpError(409, 'В проекте есть задачи. Сначала удали их.');
    state.projects = state.projects.filter((p) => p.id !== id); changed(); return json(res, 200, {});
  }
  if (method === 'POST' && url.pathname === '/api/tasks') return json(res, 200, P.createTask(await readBody(req)));
  if (method === 'DELETE' && (x = m(/^\/api\/tasks\/(\d+)$/))) { getTask(x[1]); await P.deleteTask(Number(x[1])); return json(res, 200, {}); }
  if (method === 'POST' && (x = m(/^\/api\/tasks\/(\d+)\/(start|pause|stop|comment|rework|escalate|accept|merge)$/))) {
    const id = getTask(x[1]).id; const body = await readBody(req);
    switch (x[2]) {
      case 'start': P.startTask(id); break;
      case 'pause': P.pauseTask(id); break;
      case 'stop': P.stopTask(id); break;
      case 'comment': P.commentTask(id, body.text); break;
      case 'rework': P.reworkTask(id, body.text); break;
      case 'escalate': P.escalateTask(id); break;
      case 'accept': P.acceptTask(id); break;
      case 'merge': await P.mergeTaskAction(id); break;
      default: break;
    }
    return json(res, 200, {});
  }
  if (method === 'POST' && url.pathname === '/api/claude/check') { P.setClaudeStatus(await checkClaude()); return json(res, 200, P.getClaudeStatus()); }
  if (method === 'GET' && url.pathname === '/api/chats') return json(res, 200, C.listChats());
  if (method === 'POST' && url.pathname === '/api/chats') return json(res, 200, C.createChat(await readBody(req)));
  if (method === 'GET' && (x = m(/^\/api\/chats\/(\d+)$/))) return json(res, 200, C.chatView(Number(x[1])));
  if (method === 'DELETE' && (x = m(/^\/api\/chats\/(\d+)$/))) { C.deleteChat(Number(x[1])); return json(res, 200, {}); }
  if (method === 'POST' && (x = m(/^\/api\/chats\/(\d+)\/message$/))) return json(res, 200, C.sendMessage(Number(x[1]), await readBody(req)));
  if (method === 'POST' && (x = m(/^\/api\/chats\/(\d+)\/messages\/(\d+)\/task$/))) {
    const body = await readBody(req);
    return json(res, 200, C.createTaskFromMessage(Number(x[1]), Number(x[2]), body.start));
  }
  throw new HttpError(404, 'Не найдено');
}

const server = http.createServer(async (req, res) => {
  try {
    const hosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
    if (!hosts.includes(String(req.headers.host))) return json(res, 403, { error: 'Недопустимый Host' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (!['GET', 'HEAD'].includes(req.method) && req.headers['sec-fetch-site'] !== 'same-origin')
      return json(res, 403, { error: 'Изменять данные можно только со страницы доски' });
    if (req.method === 'GET' && url.pathname === '/chat.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(WEB, 'chat.js')));
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(WEB, 'index.html')));
    }
    await route(req, res, url);
  } catch (e) {
    if (res.headersSent) return res.end();
    json(res, e instanceof HttpError ? e.status : 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', async () => {
  console.log(`Harness: http://127.0.0.1:${PORT}  (данные: ${HOME}, режим: ${AUTH_MODE})`);
  P.recover();
  P.setClaudeStatus(await checkClaude());
  if (!P.getClaudeStatus().ok) console.log('Внимание: ' + P.getClaudeStatus().problem);
});
