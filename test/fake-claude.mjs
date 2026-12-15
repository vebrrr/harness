// Заглушка `claude` для проверки конвейера без настоящих агентов. Печатает события в формате stream-json.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.0.0-fake'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }

const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
const model = get('--model');
const schema = JSON.parse(get('--json-schema') || '{}');
const keys = Object.keys(schema.properties || {});
const role = keys.includes('reply') ? 'chat' : keys.includes('rationale') ? 'triage' : keys.includes('verdict') ? 'tester' : keys.includes('result') ? 'desk' : 'executor';
const emit = (o) => console.log(JSON.stringify(o));

let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, `${role}:${model}\n`);
  emit({ type: 'system', subtype: 'init', session_id: 'fake-session', apiKeySource: 'none' });
  emit({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: `работаю как ${role} на ${model}` },
    { type: 'tool_use', name: 'Bash', input: { command: 'echo hi', description: 'проверка' } }], usage: { input_tokens: 10, output_tokens: 5 } } });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', content: 'hi\n' }] } });

  let out;
  if (role === 'chat') out = { reply: 'Предлагаю задачу.', proposal: { projectId: 1, title: 'Из чата', description: 'Описание', acceptance: ['Файл есть'] } };
  else if (role === 'triage') out = { size: 'small', rationale: 'Небольшая правка', acceptance: ['Файл feature.txt существует', 'В нём есть строка feature'] };
  else if (role === 'executor') {
    fs.appendFileSync(path.join(process.cwd(), 'feature.txt'), `feature от ${model}\n`);
    out = { done: true, summary: `Добавил feature.txt (${model})`, blockers: [] };
  } else if (role === 'tester') {
    let n = 0;
    if (process.env.FAKE_COUNTER) {
      try { n = Number(fs.readFileSync(process.env.FAKE_COUNTER, 'utf8')); } catch { n = 0; }
      fs.writeFileSync(process.env.FAKE_COUNTER, String(n + 1));
    }
    const fail = process.env.FAKE_TESTER_FAIL_ONCE === '1' && n === 0;
    out = fail
      ? { verdict: 'fail', summary: 'Не хватает строки feature', checks: [{ criterion: 'В нём есть строка feature', passed: false, note: 'строка не найдена' }], issues: ['Добавь строку feature'] }
      : { verdict: 'pass', summary: 'Всё соответствует критериям', checks: [{ criterion: 'Файл feature.txt существует', passed: true }], issues: [] };
  } else out = { summary: 'Анализ готов', result: '# Итог\nВсё хорошо.', followups: ['Проверь бюджет'] };

  emit({ type: 'result', subtype: 'success', is_error: false, result: out.summary || '', structured_output: out,
    session_id: 'fake-session', total_cost_usd: 0.0123, usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
});
