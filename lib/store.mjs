// Состояние: один JSON-файл (проекты, задачи, запуски) + журналы запусков в отдельных файлах.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

export const HOME = path.resolve(process.env.HARNESS_HOME || path.join(process.cwd(), 'data'));
fs.mkdirSync(path.join(HOME, 'logs'), { recursive: true });
const FILE = path.join(HOME, 'state.json');

export const bus = new EventEmitter();
bus.setMaxListeners(0);

const empty = () => ({ seq: {}, projects: [], tasks: [], runs: [], chats: [] });
function load() {
  try { return { ...empty(), ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
  catch { return empty(); }
}
export const state = load();

let timer = null;
export function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, FILE);
}
export function save() { if (!timer) timer = setTimeout(flush, 150); }
process.on('exit', () => { try { flush(); } catch { /* ignore */ } });

export const nextId = (kind) => { state.seq[kind] = (state.seq[kind] || 0) + 1; return state.seq[kind]; };
/** Данные изменились: сохранить и сказать доске перечитать себя. */
export function changed() { save(); bus.emit('event', { type: 'change' }); }

const logFile = (runId) => path.join(HOME, 'logs', `run-${runId}.jsonl`);
export function appendLog(run, kind, text) {
  const line = { t: Date.now(), kind, text: String(text).slice(0, 4000) };
  fs.appendFileSync(logFile(run.id), JSON.stringify(line) + '\n');
  bus.emit('event', { type: 'log', runId: run.id, taskId: run.taskId, ...line });
}
export function readLogs(runId, limit = 2000) {
  try {
    const lines = fs.readFileSync(logFile(runId), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l));
  } catch { return []; }
}
export function dropLogs(runId) { try { fs.rmSync(logFile(runId)); } catch { /* ignore */ } }
