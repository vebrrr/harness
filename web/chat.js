// Панель чата. Подключается к доске отдельным файлом; ничего не меняет, кроме собственного DOM.
(() => {
  const CSS = `
#chatPanel{position:fixed;top:0;left:0;bottom:0;width:min(470px,100vw);background:var(--surface);border-right:1px solid var(--line);box-shadow:8px 0 24px rgb(0 0 0/.18);display:flex;flex-direction:column;z-index:4}
#chatPanel[hidden]{display:none}
.chat-head{display:flex;gap:8px;align-items:center;padding:10px 12px;border-bottom:1px solid var(--line);flex-wrap:wrap}
.chat-head select{background:var(--surface);color:var(--ink);border:1px solid var(--line);border-radius:6px;padding:5px 7px;max-width:190px}
#chatLog{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px}
.cmsg{max-width:92%;padding:9px 11px;border-radius:9px;line-height:1.45;word-break:break-word;border:1px solid var(--line)}
.cmsg.user{align-self:flex-end;background:color-mix(in srgb,var(--accent) 16%,var(--surface))}
.cmsg.bot{align-self:flex-start;background:var(--tint)}
.cmsg.sys{align-self:center;color:var(--muted);font-size:12.5px;border:none;background:none;text-align:center}
.cprop{margin-top:8px;border:1px solid var(--accent);border-radius:8px;padding:8px 10px;background:var(--surface);font-size:13px}
.cprop .t{font-weight:650;margin-bottom:3px}
.cprop .m{color:var(--muted);font-size:12px;margin-bottom:4px}
.cprop ul{margin:4px 0 0;padding-left:18px}
.cprop .row{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
.cprop .done{color:var(--ok);font-weight:600;margin-top:6px}
#chatForm{border-top:1px solid var(--line);padding:10px 12px;display:flex;flex-direction:column;gap:8px}
#chatInput{background:var(--surface);color:var(--ink);border:1px solid var(--line);border-radius:6px;padding:7px 9px;min-height:64px;max-height:220px;resize:vertical;font:inherit}
.chat-row{display:flex;gap:8px;align-items:center}
.chat-row .hint{color:var(--muted);font-size:12px;margin-right:auto}
.cempty{margin:auto;color:var(--muted);text-align:center;padding:24px;max-width:340px}
.mic-on{border-color:var(--bad)!important;color:var(--bad)!important}
`;

  const PANEL = `
<div class="chat-head">
  <select id="chatSel" aria-label="Чат"></select>
  <button class="btn" id="chatNew" type="button">Новый</button>
  <select id="chatModel" aria-label="Модель">
    <option value="haiku">haiku</option><option value="sonnet">sonnet</option><option value="opus">opus</option>
  </select>
  <span class="spacer"></span>
  <button class="btn danger" id="chatDel" type="button" title="Удалить чат">Удалить</button>
  <button class="btn" id="chatClose" type="button" aria-label="Закрыть">×</button>
</div>
<div id="chatLog"></div>
<form id="chatForm">
  <textarea id="chatInput" placeholder="Опиши задачу или вопрос. Ctrl+Enter (Cmd+Enter на Mac) — отправить"></textarea>
  <div class="chat-row">
    <span class="hint" id="chatHint"></span>
    <button class="btn" id="chatMic" type="button">Микрофон</button>
    <button class="btn primary" type="submit">Отправить</button>
  </div>
</form>`;

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hint = (msg) => { $('#chatHint').textContent = msg || ''; };

  async function api(path, method = 'GET', body) {
    const r = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }

  let chats = [], cur = null, poll = null;

  function msgHtml(m, names) {
    if (m.role === 'system') return `<div class="cmsg sys">${esc(m.text)}</div>`;
    const body = `<div>${esc(m.text).replace(/\n/g, '<br>')}</div>`;
    if (m.role === 'user') return `<div class="cmsg user">${body}</div>`;
    const p = m.proposal;
    let prop = '';
    if (p) {
      const pname = names[p.projectId] || `проект #${p.projectId}`;
      const actions = p.status === 'created'
        ? `<div class="done">Создано: задача №${p.taskId}</div>`
        : `<div class="row"><button class="btn primary" data-mk="${m.id}" data-start="1">Создать и в очередь</button><button class="btn" data-mk="${m.id}" data-start="0">В бэклог</button></div>`;
      prop = `<div class="cprop"><div class="t">${esc(p.title)}</div><div class="m">${esc(pname)}</div>`
        + (p.description ? `<div>${esc(p.description).replace(/\n/g, '<br>')}</div>` : '')
        + (p.acceptance?.length ? `<ul>${p.acceptance.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>` : '')
        + `${actions}</div>`;
    }
    return `<div class="cmsg bot">${body}${prop}</div>`;
  }

  function renderLog() {
    const log = $('#chatLog');
    if (!cur) { log.innerHTML = '<div class="cempty">Создай чат. Здесь можно обсудить задачу и поставить её на доску.</div>'; return; }
    if (!cur.messages.length && !cur.busy) {
      log.innerHTML = '<div class="cempty">Опиши задачу своими словами или продиктуй. Например: «в Harness сделай ...».</div>';
      return;
    }
    const names = Object.fromEntries((cur.projects || []).map((p) => [p.id, p.name]));
    log.innerHTML = cur.messages.map((m) => msgHtml(m, names)).join('') + (cur.busy ? '<div class="cmsg sys">Думаю…</div>' : '');
    log.scrollTop = log.scrollHeight;
  }

  async function loadChat(id) {
    cur = await api(`/api/chats/${id}`);
    $('#chatSel').value = String(id);
    $('#chatModel').value = cur.model;
    renderLog();
    clearTimeout(poll);
    if (cur.busy) poll = setTimeout(() => loadChat(id).catch(() => {}), 2500);
  }

  async function refresh(selectId) {
    chats = await api('/api/chats');
    $('#chatSel').innerHTML = chats.map((c) => `<option value="${c.id}">${esc(c.title)}</option>`).join('') || '<option value="">Нет чатов</option>';
    const id = selectId || cur?.id || chats[0]?.id;
    if (id) await loadChat(id);
    else { cur = null; renderLog(); }
  }

  async function send(e) {
    e.preventDefault();
    const ta = $('#chatInput');
    const text = ta.value.trim();
    if (!text) return;
    const model = $('#chatModel').value;
    try {
      if (!cur) { const c = await api('/api/chats', 'POST', { model }); await refresh(c.id); }
      await api(`/api/chats/${cur.id}/message`, 'POST', { text, model });
      ta.value = '';
      hint('');
      await refresh(cur.id);
    } catch (err) { hint(err.message); }
  }

  function mount() {
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.append(style);
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.id = 'chatBtn';
    btn.type = 'button';
    btn.textContent = 'Чат';
    $('#projectsBtn').before(btn);
    const panel = document.createElement('aside');
    panel.id = 'chatPanel';
    panel.hidden = true;
    panel.innerHTML = PANEL;
    document.body.append(panel);
    return { btn, panel };
  }

  const { btn, panel } = mount();

  btn.onclick = () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) refresh().catch((e) => hint(e.message));
  };
  $('#chatClose').onclick = () => { panel.hidden = true; };
  $('#chatNew').onclick = async () => {
    try { const c = await api('/api/chats', 'POST', { model: $('#chatModel').value }); await refresh(c.id); }
    catch (err) { hint(err.message); }
  };
  $('#chatSel').onchange = (e) => loadChat(Number(e.target.value)).catch((err) => hint(err.message));
  $('#chatDel').onclick = async () => {
    if (!cur || !confirm('Удалить чат? История пропадёт, задачи на доске останутся.')) return;
    try { await api(`/api/chats/${cur.id}`, 'DELETE'); cur = null; await refresh(); }
    catch (err) { hint(err.message); }
  };
  $('#chatForm').onsubmit = send;
  $('#chatInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); $('#chatForm').requestSubmit(); }
  });
  $('#chatLog').onclick = async (e) => {
    const b = e.target.closest('[data-mk]');
    if (!b || !cur) return;
    b.disabled = true;
    try {
      await api(`/api/chats/${cur.id}/messages/${b.dataset.mk}/task`, 'POST', { start: b.dataset.start === '1' });
      await loadChat(cur.id);
    } catch (err) { hint(err.message); b.disabled = false; }
  };

  // Голос: Web Speech API (Chrome, Edge). Если его нет, остаётся диктовка macOS (дважды Fn).
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const mic = $('#chatMic');
  if (!SR) {
    mic.disabled = true;
    mic.title = 'В этом браузере нет голосового ввода. На Mac: дважды нажми Fn в поле ввода (диктовка macOS).';
  } else {
    const rec = new SR();
    rec.lang = 'ru-RU';
    rec.continuous = true;
    rec.interimResults = false;
    let on = false;
    const setOff = () => { on = false; mic.classList.remove('mic-on'); mic.textContent = 'Микрофон'; };
    rec.onresult = (ev) => {
      let t = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) if (ev.results[i].isFinal) t += ev.results[i][0].transcript;
      if (t) { const ta = $('#chatInput'); ta.value = `${ta.value.trim()} ${t.trim()}`.trim(); }
    };
    rec.onerror = (ev) => { hint(ev.error === 'not-allowed' ? 'Нет доступа к микрофону' : `Микрофон: ${ev.error}`); setOff(); };
    rec.onend = () => { if (on) { try { rec.start(); } catch { setOff(); } } };
    mic.onclick = () => {
      if (on) { rec.stop(); setOff(); return; }
      on = true;
      try { rec.start(); } catch { setOff(); return; }
      mic.classList.add('mic-on');
      mic.textContent = 'Слушаю…';
    };
  }

  // Ответ чата приходит фоном: сервер присылает событие, панель перечитывает чат.
  const es = new EventSource('/api/events');
  es.onmessage = (m) => {
    const ev = JSON.parse(m.data);
    if (ev.type === 'chat' && cur && ev.chatId === cur.id) loadChat(cur.id).catch(() => {});
  };

  refresh().catch(() => {});
})();
