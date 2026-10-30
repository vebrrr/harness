// Настройки по умолчанию. Любые поля можно переопределить в harness.config.json рядом с server.mjs.
import fs from 'node:fs';

const defaults = {
  language: 'Russian',        // язык отчётов и комментариев агентов
  maxParallel: 2,             // сколько агентов одновременно (лимит подписки общий!)
  maxAttempts: 2,             // попыток исполнителя на задачу, потом «Нужно внимание»
  ladder: ['haiku', 'sonnet', 'opus'],  // порядок эскалации моделей
  // триаж определяет размер задачи, размер задаёт модель по умолчанию
  routing: {
    small:  { model: 'haiku',  effort: 'low' },
    medium: { model: 'sonnet', effort: 'medium' },
    large:  { model: 'opus',   effort: 'high' },
  },
  triage: { model: 'haiku', effort: 'low' },
  timeoutMin: { triage: 5, executor: 45, tester: 25, desk: 20, check: 20 },
};

let user = {};
try {
  user = JSON.parse(fs.readFileSync(new URL('../harness.config.json', import.meta.url), 'utf8'));
} catch { /* файла нет — работаем с настройками по умолчанию */ }

export const CONFIG = {
  ...defaults, ...user,
  routing: { ...defaults.routing, ...(user.routing || {}) },
  timeoutMin: { ...defaults.timeoutMin, ...(user.timeoutMin || {}) },
};
