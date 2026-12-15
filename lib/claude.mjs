// Единственная точка запуска агентов: настоящий `claude -p` (headless Claude Code).
// По умолчанию работает на подписке: ключи API вычищаются из окружения.
// HARNESS_AUTH=api — оставить ключи и работать по API (запасной режим).
import { spawn, execFile } from 'node:child_process';

export const AUTH_MODE = process.env.HARNESS_AUTH === 'api' ? 'api' : 'subscription';
const API_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];

const BIN = process.env.HARNESS_CLAUDE_BIN || 'claude';
const BIN_ARGS = process.env.HARNESS_CLAUDE_BIN_ARGS ? JSON.parse(process.env.HARNESS_CLAUDE_BIN_ARGS) : [];

export class RateLimitError extends Error {
  constructor(msg, resetsAt) { super(msg); this.name = 'RateLimitError'; this.resetsAt = resetsAt || null; }
}
export class AbortedError extends Error {
  constructor() { super('Остановлено'); this.name = 'AbortedError'; }
}

export function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_ENV;
  if (AUTH_MODE === 'subscription') for (const k of API_VARS) delete env[k];
  return env;
}

export function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* уже завершён */ }
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ok */ } }, 10000).unref();
}

/** Проверка при старте: установлен ли claude и вошёл ли ты через подписку. */
export function checkClaude() {
  const run = (args) => new Promise((resolve) => {
    execFile(BIN, [...BIN_ARGS, ...args], { timeout: 30000, env: cleanEnv(), windowsHide: true },
      (err, stdout) => resolve({ err, out: String(stdout || '') }));
  });
  return (async () => {
    const v = await run(['--version']);
    if (v.err) return { ok: false, problem: 'Claude Code не найден. Установи его и выполни `claude auth login`.' };
    const a = await run(['auth', 'status']);
    try {
      const j = JSON.parse(a.out);
      if (j.loggedIn === false) return { ok: false, version: v.out.trim(), problem: 'Claude Code не авторизован: выполни `claude auth login`.' };
      if (AUTH_MODE === 'subscription' && j.authMethod && j.authMethod !== 'claude.ai')
        return { ok: false, version: v.out.trim(), problem: `Вход выполнен не через подписку (${j.authMethod}). Выполни \`claude auth login\` и выбери аккаунт claude.ai.` };
    } catch { /* формат ответа неизвестен — не блокируем, защита сработает при запуске */ }
    return { ok: true, version: v.out.trim() };
  })();
}

function toolLine(b) {
  const i = b.input || {};
  switch (b.name) {
    case 'Bash': return `$ ${String(i.command || '').slice(0, 300)}${i.description ? ` — ${i.description}` : ''}`;
    case 'Read': return `Read ${i.file_path || ''}`;
    case 'Edit': case 'Write': case 'NotebookEdit': return `${b.name} ${i.file_path || ''}`;
    case 'Glob': case 'Grep': return `${b.name} ${i.pattern || ''}`;
    case 'WebSearch': return `WebSearch ${i.query || ''}`;
    case 'WebFetch': return `WebFetch ${i.url || ''}`;
    default: return b.name;
  }
}

function lastLine(content) {
  const text = Array.isArray(content) ? content.map((c) => c.text || '').join('\n') : String(content || '');
  const l = text.trim().split('\n').filter(Boolean).pop() || '';
  return l.slice(0, 220);
}

/**
 * Запуск одного агента.
 * opts: { cwd, prompt, model, effort, system, tools, allowedTools[], disallowedTools[], permissionMode,
 *         schema, resume, addDirs[], timeoutMs, signal, onLog(kind,text), onSession(id) }
 * Возвращает { result, structured, sessionId, usage, costUsd }.
 */
export function runClaude(opts) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', opts.model, '--strict-mcp-config'];
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.system) args.push('--append-system-prompt', opts.system);
  if (opts.tools != null) args.push('--tools', opts.tools);
  if (opts.allowedTools?.length) args.push('--allowedTools', opts.allowedTools.join(','));
  if (opts.disallowedTools?.length) args.push('--disallowedTools', opts.disallowedTools.join(','));
  if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
  if (opts.schema) args.push('--json-schema', JSON.stringify(opts.schema));
  if (opts.resume) args.push('--resume', opts.resume);
  for (const d of opts.addDirs || []) args.push('--add-dir', d);

  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new AbortedError());
    const child = spawn(BIN, [...BIN_ARGS, ...args], {
      cwd: opts.cwd, env: cleanEnv({ HARNESS_AGENT: '1' }),
      stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
    });

    const log = opts.onLog || (() => {});
    let buf = '', stderr = '', final = null, sessionId = null;
    let rateLimited = null, aborted = false, timedOut = false, guardError = null;
    const perMessage = new Map(); // usage по message.id: повторы заменяют, а не складываются

    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; killTree(child); }, opts.timeoutMs) : null;
    const onAbort = () => { aborted = true; killTree(child); };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    function handle(obj) {
      switch (obj.type) {
        case 'system':
          if (obj.subtype === 'init') {
            sessionId = obj.session_id || sessionId;
            if (sessionId) opts.onSession?.(sessionId);
            // последняя линия обороны: на подписке ключ API быть не должен
            if (AUTH_MODE === 'subscription' && obj.apiKeySource && obj.apiKeySource !== 'none') {
              guardError = `Обнаружен ключ API (${obj.apiKeySource}). Агент остановлен, чтобы не тратить деньги по API.`;
              killTree(child);
            }
          }
          break;
        case 'rate_limit_event': {
          const info = obj.rate_limit_info || obj;
          if (info.status === 'rejected') {
            let r = info.resetsAt || info.resets_at || null;
            if (typeof r === 'number' && r < 1e12) r *= 1000;
            rateLimited = { resetsAt: typeof r === 'number' ? r : null };
          }
          break;
        }
        case 'assistant': {
          const m = obj.message || {};
          if (m.id && m.usage) perMessage.set(m.id, m.usage);
          for (const b of m.content || []) {
            if (b.type === 'text' && b.text?.trim()) log('text', b.text.trim());
            else if (b.type === 'tool_use') log('tool', toolLine(b));
          }
          break;
        }
        case 'user': {
          const c = obj.message?.content;
          if (Array.isArray(c)) for (const b of c) {
            if (b.type === 'tool_result') {
              const l = lastLine(b.content);
              if (l) log(b.is_error ? 'error' : 'info', `↳ ${l}`);
            }
          }
          break;
        }
        case 'result': final = obj; break;
        default: break;
      }
    }

    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        try { handle(JSON.parse(line)); } catch { /* не JSON — пропускаем */ }
      }
    });
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    child.on('error', (e) => { cleanup(); reject(new Error(`Не удалось запустить claude: ${e.message}`)); });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.prompt);

    function cleanup() { if (timer) clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort); }

    child.on('close', (code) => {
      cleanup();
      if (aborted) return reject(new AbortedError());
      if (guardError) return reject(new Error(guardError));
      if (timedOut) return reject(new Error(`Превышен лимит времени (${Math.round(opts.timeoutMs / 60000)} мин)`));
      if (!final) {
        const msg = `claude завершился без результата (код ${code}). ${stderr.trim().slice(-500)}`;
        return reject(rateLimited ? new RateLimitError(msg, rateLimited.resetsAt) : new Error(msg));
      }
      if (final.is_error) {
        const text = String(final.result || final.subtype || 'ошибка');
        if (rateLimited || /usage limit|rate limit|limit reached/i.test(text))
          return reject(new RateLimitError(text, rateLimited?.resetsAt));
        return reject(new Error(text));
      }
      const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const u = final.usage || null;
      if (u) {
        sum.input = u.input_tokens || 0; sum.output = u.output_tokens || 0;
        sum.cacheRead = u.cache_read_input_tokens || 0; sum.cacheWrite = u.cache_creation_input_tokens || 0;
      } else {
        for (const x of perMessage.values()) {
          sum.input += x.input_tokens || 0; sum.output += x.output_tokens || 0;
          sum.cacheRead += x.cache_read_input_tokens || 0; sum.cacheWrite += x.cache_creation_input_tokens || 0;
        }
      }
      resolve({
        result: String(final.result || ''), structured: final.structured_output || null,
        sessionId: final.session_id || sessionId, usage: sum, costUsd: final.total_cost_usd || 0,
      });
    });
  });
}
