// Сквозная проверка: сервер + заглушка claude + настоящий git. Запуск: npm test
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
const port = 43000 + Math.floor(Math.random() * 1000);
const repo = path.join(tmp, 'repo');
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString();

fs.mkdirSync(repo);
sh(repo, 'init', '-b', 'main');
fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
sh(repo, 'add', '-A');
sh(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init');

const fakeLog = path.join(tmp, 'fake.log');
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], env: {
  ...process.env, HARNESS_HOME: path.join(tmp, 'data'), HARNESS_PORT: String(port),
  HARNESS_CLAUDE_BIN: process.execPath, HARNESS_CLAUDE_BIN_ARGS: JSON.stringify([path.join(root, 'test/fake-claude.mjs')]),
  FAKE_LOG: fakeLog, FAKE_COUNTER: path.join(tmp, 'counter'), FAKE_TESTER_FAIL_ONCE: '1' } });
const ready = new Promise((res) => server.stdout.on('data', (d) => { if (String(d).includes('Harness:')) res(); }));

function req(method, p, body, headers = { 'Sec-Fetch-Site': 'same-origin' }) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...headers, ...(data ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: s ? JSON.parse(s) : null }));
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
async function waitFor(fn, label, ms = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 250)); }
  throw new Error('Не дождались: ' + label);
}
const ok = (m) => console.log('  ✓', m);

try {
  await ready;
  await waitFor(async () => (await req('GET', '/api/board')).json.claude?.ok, 'проверка claude');
  ok('сервер запущен, claude найден');

  assert.equal((await req('POST', '/api/tasks', {}, {})).status, 403);
  ok('запись без страницы доски отклонена');

  // ---- код ----
  const proj = (await req('POST', '/api/projects', { name: 'Demo', kind: 'code', path: repo, checks: 'node -e "process.exit(0)"', allowedCommands: 'node' })).json;
  assert.equal(proj.baseBranch, 'main');
  const task = (await req('POST', '/api/tasks', { projectId: proj.id, title: 'Добавить feature.txt', description: 'Файл с текстом', start: true })).json;
  await waitFor(async () => (await req('GET', `/api/tasks/${task.id}`)).json.task.status === 'review', 'ревью кода');
  const d = (await req('GET', `/api/tasks/${task.id}`)).json;
  const roles = d.runs.map((r) => r.role).join(',');
  assert.equal(roles, 'triage,executor,checks,tester,executor,checks,tester');
  const exModels = d.runs.filter((r) => r.role === 'executor').map((r) => r.model);
  assert.deepEqual(exModels, ['haiku', 'sonnet']);
  assert.equal(d.task.size, 'small');
  assert.ok(d.task.acceptance.length === 2);
  ok('триаж → haiku; тестер отклонил → вторая попытка автоматически на sonnet → ревью');

  const logs = (await req('GET', `/api/runs/${d.runs[1].id}/logs`)).json;
  assert.ok(logs.some((l) => l.kind === 'tool'));
  ok('журнал запуска записан');

  assert.equal((await req('POST', `/api/tasks/${task.id}/merge`, {})).status, 200);
  assert.ok(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8').includes('feature'));
  assert.equal(sh(repo, 'log', '--oneline').split('\n').filter(Boolean).length >= 2, true);
  ok('слияние в main выполнено, файл на месте');

  // ---- повседневные ----
  const desk = (await req('POST', '/api/projects', { name: 'Маркетинг', kind: 'desk' })).json;
  const t2 = (await req('POST', '/api/tasks', { projectId: desk.id, title: 'Разобрать бюджет кампаний', start: true })).json;
  await waitFor(async () => (await req('GET', `/api/tasks/${t2.id}`)).json.task.status === 'review', 'ревью desk');
  const d2 = (await req('GET', `/api/tasks/${t2.id}`)).json;
  assert.equal(d2.runs.at(-1).details.result.startsWith('# Итог'), true);
  assert.equal((await req('POST', `/api/tasks/${t2.id}/accept`, {})).status, 200);
  ok('повседневная задача: результат получен и принят');

  const board = (await req('GET', '/api/board')).json;
  assert.ok(board.byModel.haiku && board.byModel.sonnet);
  assert.ok(board.tasks.every((t) => t.status === 'done'));
  ok('учёт токенов по моделям ведётся');

  // ---- чат ----
  const chat = (await req('POST', '/api/chats', { model: 'sonnet' })).json;
  await req('POST', `/api/chats/${chat.id}/message`, { text: 'Сделай ещё один файл', model: 'sonnet' });
  await waitFor(async () => !(await req('GET', `/api/chats/${chat.id}`)).json.busy, 'ответ чата');
  const cv = (await req('GET', `/api/chats/${chat.id}`)).json;
  const pm = cv.messages.find((m) => m.proposal);
  assert.ok(pm, 'чат должен предложить задачу');
  assert.equal(pm.proposal.status, 'pending');
  const before = (await req('GET', '/api/board')).json.tasks.length;
  assert.equal((await req('POST', `/api/chats/${chat.id}/messages/${pm.id}/task`, { start: false })).status, 200);
  assert.equal((await req('GET', '/api/board')).json.tasks.length, before + 1);
  assert.equal((await req('POST', `/api/chats/${chat.id}/messages/${pm.id}/task`, { start: false })).status, 409);
  ok('чат предлагает задачу, кнопка создаёт её один раз');

  const calls = fs.readFileSync(fakeLog, 'utf8').trim().split('\n');
  assert.equal(calls[0], 'triage:haiku');
  console.log('\nВсе проверки пройдены.');
} catch (e) {
  console.error('\nОШИБКА:', e.message);
  process.exitCode = 1;
} finally {
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
