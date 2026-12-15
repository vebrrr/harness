// Чат-планировщик: отвечает на вопросы по проектам и предлагает задачи.
// Ничего в проектах не меняет и задач сам не создаёт: создание только по кнопке человека.
import fs from 'node:fs';
import path from 'node:path';
import { state, nextId, changed, save, bus, HOME } from './store.mjs';
import { runClaude, RateLimitError, AbortedError } from './claude.mjs';
import { CONFIG } from './config.mjs';
import { HttpError, createTask } from './pipeline.mjs';

const CHAT_DIR = path.join(HOME, 'chat');
const MODELS = ['haiku', 'sonnet', 'opus'];
const READ_TOOLS = 'Read,Glob,Grep,WebSearch,WebFetch';
const MAX_MESSAGES = 300;
const running = new Set();

const SCHEMA = {
  type: 'object', required: ['reply', 'proposal'],
  properties: {
    reply: { type: 'string' },
    proposal: {
      type: ['object', 'null'], required: ['projectId', 'title', 'description', 'acceptance'],
      properties: {
        projectId: { type: 'integer' }, title: { type: 'string' }, description: { type: 'string' },
        acceptance: { type: 'array', items: { type: 'string' } },
      },
    },
  },
};

const SYSTEM = () => `You are the planning assistant of a personal task board for software and marketing work.
Reply in ${CONFIG.language}, concisely.
You can read the registered project folders and the web. You cannot edit files, run commands, merge, or start work.
The owner sees your reply and decides what happens next.
When the owner describes work to be done, put a concrete draft into "proposal": the project id from the list, a short title,
a description with the context the person doing the work will need, and 2-6 short, verifiable acceptance criteria.
The owner creates the task with a button, so you may propose early and refine the draft in later turns.
When there is no task to propose, set "proposal" to null. Ask at most one clarifying question at a time, and only when the draft cannot be made without it.
For code projects, look at the actual code before writing acceptance criteria so they match the repository.
Never invent project ids.`;

const publicChat = (c) => ({ id: c.id, title: c.title, model: c.model, updatedAt: c.updatedAt, busy: running.has(c.id) });
const find = (id) => {
  const c = state.chats.find((x) => x.id === Number(id));
  if (!c) throw new HttpError(404, 'Чат не найден');
  return c;
};
const trim = (c) => { if (c.messages.length > MAX_MESSAGES) c.messages.splice(0, c.messages.length - MAX_MESSAGES); };
const notify = (chatId) => { save(); bus.emit('event', { type: 'chat', chatId }); };

export function listChats() {
  return [...state.chats].sort((a, b) => b.updatedAt - a.updatedAt).map(publicChat);
}

export function chatView(id) {
  const c = find(id);
  return { ...publicChat(c), messages: c.messages.slice(-MAX_MESSAGES),
    projects: state.projects.map((p) => ({ id: p.id, name: p.name })) };
}

export function createChat(body) {
  const model = MODELS.includes(body.model) ? body.model : 'sonnet';
  const c = { id: nextId('chat'), title: String(body.title || '').trim() || 'Новый чат', model,
    sessionId: null, messages: [], createdAt: Date.now(), updatedAt: Date.now() };
  state.chats.push(c);
  changed();
  return publicChat(c);
}

export function deleteChat(id) {
  const c = find(id);
  if (running.has(c.id)) throw new HttpError(409, 'Чат отвечает, подожди');
  state.chats = state.chats.filter((x) => x.id !== c.id);
  changed();
}

export function sendMessage(id, body) {
  const c = find(id);
  const text = String(body.text || '').trim();
  if (!text) throw new HttpError(400, 'Пустое сообщение');
  if (running.has(c.id)) throw new HttpError(409, 'Ещё отвечаю на прошлое сообщение');
  if (MODELS.includes(body.model)) c.model = body.model;
  if (!c.messages.length) c.title = text.replace(/\s+/g, ' ').slice(0, 48);
  const msg = { id: nextId('msg'), role: 'user', text, createdAt: Date.now() };
  c.messages.push(msg);
  trim(c);
  c.updatedAt = Date.now();
  running.add(c.id);
  notify(c.id);
  runTurn(c, text).catch(() => {}).finally(() => { running.delete(c.id); notify(c.id); });
  return msg;
}

export function createTaskFromMessage(chatId, msgId, start) {
  const c = find(chatId);
  const m = c.messages.find((x) => x.id === Number(msgId));
  if (!m?.proposal) throw new HttpError(404, 'Предложение не найдено');
  if (m.proposal.status === 'created') throw new HttpError(409, `Задача уже создана (№${m.proposal.taskId})`);
  const p = m.proposal;
  const task = createTask({ projectId: p.projectId, title: p.title, description: p.description,
    acceptance: p.acceptance, start: !!start });
  p.status = 'created';
  p.taskId = task.id;
  c.updatedAt = Date.now();
  changed();
  return task;
}

function projectContext() {
  if (!state.projects.length) return '(проектов нет)';
  return state.projects.map((p) => {
    const where = p.kind === 'code'
      ? `git-репозиторий, базовая ветка ${p.baseBranch}, папка ${p.path}`
      : (p.path ? `папка с материалами ${p.path}` : 'без папки, только текст');
    const checks = p.checks?.length ? `; проверки: ${p.checks.join(', ')}` : '';
    const notes = p.notes ? `; заметки: ${p.notes.replace(/\n/g, ' / ')}` : '';
    return `- #${p.id} "${p.name}" (${p.kind === 'code' ? 'код' : 'повседневные задачи'}; ${where}${checks}${notes})`;
  }).join('\n');
}

function taskContext() {
  return state.tasks.slice(-15).map((t) => {
    const p = state.projects.find((x) => x.id === t.projectId);
    return `- #${t.id} [${t.status}] ${t.title}${p ? ` (${p.name})` : ''}`;
  }).join('\n') || '(задач нет)';
}

async function runTurn(c, text) {
  fs.mkdirSync(CHAT_DIR, { recursive: true });
  const run = { id: nextId('run'), taskId: 0, role: 'chat', status: 'running', model: c.model, effort: 'medium',
    startedAt: Date.now(), endedAt: null, usage: null, costUsd: 0, summary: '', details: {} };
  state.runs.push(run);
  const prompt = `Registered projects:\n${projectContext()}\n\nRecent tasks on the board (oldest first):\n${taskContext()}\n\nOwner's message:\n${text}`;
  const hadSession = !!c.sessionId;
  try {
    const out = await runClaude({
      cwd: CHAT_DIR, addDirs: state.projects.map((p) => p.path).filter(Boolean),
      model: c.model, effort: 'medium', system: SYSTEM(), prompt,
      tools: READ_TOOLS, allowedTools: READ_TOOLS.split(','), disallowedTools: ['Bash', 'Edit', 'Write', 'NotebookEdit'],
      permissionMode: 'default', schema: SCHEMA, resume: c.sessionId || undefined, timeoutMs: 10 * 60000,
    });
    const s = out.structured || { reply: out.result, proposal: null };
    const known = s.proposal && state.projects.some((p) => p.id === s.proposal.projectId);
    c.sessionId = out.sessionId || c.sessionId;
    c.messages.push({ id: nextId('msg'), role: 'assistant', text: s.reply || '(пустой ответ)',
      proposal: known ? { ...s.proposal, status: 'pending', taskId: null } : null, createdAt: Date.now() });
    Object.assign(run, { status: 'ok', usage: out.usage, costUsd: out.costUsd, summary: 'Ответ чата' });
  } catch (e) {
    Object.assign(run, { status: e instanceof AbortedError ? 'stopped' : 'error', summary: e.message });
    if (e instanceof RateLimitError) {
      c.messages.push({ id: nextId('msg'), role: 'system', text: 'Лимит подписки исчерпан. Попробуй позже или выбери другую модель.', createdAt: Date.now() });
    } else {
      let msg = `Ошибка: ${e.message}`;
      if (hadSession) { c.sessionId = null; msg += '. Прошлый контекст чата сброшен, повтори сообщение.'; }
      c.messages.push({ id: nextId('msg'), role: 'system', text: msg, createdAt: Date.now() });
    }
  } finally {
    run.endedAt = Date.now();
    c.updatedAt = Date.now();
    trim(c);
    changed();
  }
}
