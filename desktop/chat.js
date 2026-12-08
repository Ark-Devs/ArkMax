// Chat view for Claude Code and Codex panes. The agent runs in its JSON mode (app/src-tauri/src/chat.rs) and this
// renders its events as an app: markdown answers, thinking, tool cards, permission prompts, attachments, a file tree.
// A chat pane keeps a hidden terminal that mirrors the conversation as plain text, so saving, the phone remote and
// `arkmax read` work unchanged.
(() => {
  if (!window.pty || !window.pty.chatOpen) return; // the 0.x Electron build has no chat view
  const { el } = UI;
  const views = new Map(); // chat id -> view
  const html = (text) => DOMPurify.sanitize(marked.parse(String(text || ''), { gfm: true, breaks: false }));
  const IMG = /\.(png|jpe?g|gif|webp)$/i;
  const PDF = /\.pdf$/i;

  window.pty.onChatLine((id, line) => views.get(id)?.line(line));
  window.pty.onChatExit((id, code) => views.get(id)?.exit(code));
  window.pty.onChatErr((id, text) => views.get(id)?.stderr(text));

  const MODES = {
    claude: [['default', 'Ask before edits'], ['acceptEdits', 'Accept edits'], ['plan', 'Plan only'], ['bypassPermissions', 'Full access']],
    codex: [['read-only', 'Read only'], ['workspace-write', 'Edit this folder'], ['danger-full-access', 'Full access']],
  };
  const MODELS = {
    claude: [['', 'Default model'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']],
    codex: [['', 'Default model']],
  };

  const base = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || p;
  const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
  function toolLabel(name, input) {
    const i = input || {};
    const f = i.file_path || i.path || i.notebook_path;
    switch (name) {
      case 'Bash': case 'PowerShell': return ['$', i.command || ''];
      case 'Read': return ['Read', base(f)];
      case 'Write': return ['Write', base(f)];
      case 'Edit': case 'MultiEdit': case 'NotebookEdit': return ['Edit', base(f)];
      case 'Glob': return ['Find', i.pattern || ''];
      case 'Grep': return ['Search', i.pattern || ''];
      case 'WebFetch': return ['Fetch', i.url || ''];
      case 'WebSearch': return ['Web search', i.query || ''];
      case 'Task': case 'Agent': return ['Agent', i.description || i.subagent_type || ''];
      case 'TodoWrite': return ['Todos', (i.todos || []).length + ' items'];
      default: return [name, Object.values(i).filter((v) => typeof v === 'string').join(' ').slice(0, 120)];
    }
  }
  const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x.type === 'text' ? x.text : x.type === 'image' ? '[image]' : '')).join('\n') : JSON.stringify(c || ''));

  function create(pane, opts) {
    const agent = opts.agent;
    const id = pane.ptyId;
    let cwd = opts.cwd;
    let sessionId = typeof opts.resume === 'string' ? opts.resume : '';
    let model = opts.model || store.get('chatModel:' + agent, '');
    let mode = opts.mode || store.get('chatMode:' + agent, agent === 'codex' ? 'workspace-write' : 'default');
    let running = false;
    let alive = false; // Claude process running
    let errText = '';
    let turnStart = 0;
    let attachments = []; // paths
    const parts = new Map(); // message part key -> {el, text, kind}
    const cards = new Map(); // tool id -> card
    let curMsg = '';
    let thinkTokens = 0;

    // ---------- DOM ----------
    const root = el('div', 'chat');
    const bar = el('div', 'cbar');
    const sel = (list, value, onchange, title) => {
      const s = el('select');
      s.title = title;
      for (const [v, label] of list) { const o = el('option', null, label); o.value = v; if (v === value) o.selected = true; s.append(o); }
      s.onchange = () => onchange(s.value);
      return s;
    };
    const modelSel = sel(MODELS[agent], model, (v) => { model = v; store.set('chatModel:' + agent, v); if (agent === 'claude' && alive) restart(); }, 'Model');
    const modeSel = sel(MODES[agent], mode, (v) => { mode = v; store.set('chatMode:' + agent, v); if (agent === 'claude' && alive) restart(); }, agent === 'codex' ? 'What Codex may do (it does not ask in chat mode)' : 'When Claude asks before acting');
    const filesBtn = el('button', 'cbtn', 'Files');
    filesBtn.title = 'Project files';
    const sess = el('span', 'micro csess');
    bar.append(modelSel, modeSel, sess, filesBtn);
    const body = el('div', 'cbody');
    const ct = el('div', 'ct');
    const cf = el('div', 'cf');
    body.append(ct, cf);
    const cc = el('div', 'cc');
    const atts = el('div', 'catts');
    const row = el('div', 'crow2');
    const plus = el('button', 'cplus', '+');
    plus.title = 'Attach files or images';
    const ta = el('textarea');
    ta.rows = 1;
    ta.placeholder = 'Message ' + (agent === 'codex' ? 'Codex' : 'Claude') + '…  (Enter to send, Shift+Enter for a new line)';
    const go = el('button', 'csend', 'Send');
    row.append(plus, ta, go);
    cc.append(atts, row);
    root.append(bar, body, cc);
    const empty = el('div', 'cempty');
    empty.append(el('div', 'display', agent === 'codex' ? 'Codex' : 'Claude'), el('div', 'micro', 'chat view · ' + UI.shortPath(cwd, host.home)));
    ct.append(empty);
    const showSession = () => { sess.textContent = sessionId ? 'session ' + sessionId.slice(0, 8) : 'new session'; };
    showSession();

    // ---------- helpers ----------
    const atBottom = () => ct.scrollHeight - ct.scrollTop - ct.clientHeight < 80;
    const scroll = (force) => { if (force || atBottom()) requestAnimationFrame(() => { ct.scrollTop = ct.scrollHeight; }); };
    const add = (node, force) => { const stick = atBottom(); empty.remove(); ct.append(node); scroll(force || stick); return node; };
    const mirror = (text) => { try { pane.term.write(String(text).replace(/\r?\n/g, '\r\n')); } catch { /* disposed */ } };
    const decorate = (box) => {
      for (const pre of box.querySelectorAll('pre')) {
        if (pre.querySelector('.ccopy')) continue;
        const b = el('button', 'ccopy', 'Copy');
        b.onclick = () => { window.pty.clipWrite(pre.innerText.replace(/Copy$/, '')); b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1200); };
        pre.append(b);
      }
    };
    ct.addEventListener('click', (e) => {
      const a = e.target.closest('a[href]');
      if (a) { e.preventDefault(); window.pty.openUrl(a.getAttribute('href')).catch(() => {}); }
    });

    function setRunning(on) {
      running = on;
      go.textContent = on ? 'Stop' : 'Send';
      go.classList.toggle('stop', on);
      root.classList.toggle('busy', on);
      if (on) { turnStart = Date.now(); setStatus(pane, 'running', ''); }
    }
    function note(text, cls) { return add(el('div', 'cnote ' + (cls || ''), text)); }

    // ---------- transcript pieces ----------
    function userBubble(text, files, earlier) {
      const b = el('div', 'cmsg user' + (earlier ? ' earlier' : ''));
      if (files && files.length) {
        const fl = el('div', 'cfiles');
        for (const f of files) fl.append(fileChip(f, false));
        b.append(fl);
      }
      if (text) b.append(el('div', 'ctext', text));
      return add(b, !earlier);
    }
    function textPart(key, text, earlier) {
      let p = parts.get(key);
      if (!p) {
        const box = el('div', 'cmsg bot md' + (earlier ? ' earlier' : ''));
        p = { el: box, text: '', kind: 'text', raf: 0 };
        parts.set(key, p);
        add(box);
      }
      p.text = text;
      if (!p.raf) p.raf = requestAnimationFrame(() => { p.raf = 0; const stick = atBottom(); p.el.innerHTML = html(p.text); decorate(p.el); scroll(stick); });
      return p;
    }
    function thinkPart(key, text) {
      let p = parts.get(key);
      if (!p) {
        const d = el('details', 'cthink');
        const s = el('summary', null, 'Thinking…');
        const body = el('div', 'cthinkb');
        d.append(s, body);
        p = { el: d, sum: s, body, text: '', kind: 'think', t0: Date.now() };
        parts.set(key, p);
        add(d);
      }
      if (text) { p.text = text; p.body.textContent = text; }
      return p;
    }
    function endThink(p) {
      if (!p || p.done) return;
      p.done = true;
      const secs = Math.max(1, Math.round((Date.now() - p.t0) / 1000));
      p.sum.textContent = 'Thought for ' + secs + 's' + (thinkTokens ? ' · ~' + thinkTokens + ' tokens' : '');
      if (!p.text) p.body.textContent = 'The model keeps its reasoning private in this mode.';
    }
    function toolCard(toolId, name, input, earlier) {
      let c = cards.get(toolId);
      if (!c) {
        const d = el('details', 'ctool' + (earlier ? ' earlier' : ''));
        const s = el('summary');
        const k = el('span', 'ck');
        const v = el('span', 'cv');
        const st = el('span', 'cst');
        s.append(k, v, st);
        const out = el('pre', 'cout');
        d.append(s, out);
        c = { el: d, k, v, st, out, name };
        cards.set(toolId, c);
        add(d);
      }
      if (input) {
        const [k, v] = toolLabel(name, input);
        c.k.textContent = k;
        c.v.textContent = clip(v, 160);
        c.input = input;
        if (input.old_string !== undefined || input.content !== undefined) {
          c.out.textContent = input.old_string !== undefined ? '− ' + String(input.old_string).slice(0, 1500) + '\n+ ' + String(input.new_string || '').slice(0, 1500) : String(input.content).slice(0, 3000);
        }
      }
      if (!earlier && !c.done) c.st.className = 'cst run';
      return c;
    }
    function toolResult(toolId, content, isError) {
      const c = cards.get(toolId);
      if (!c) return;
      c.done = true;
      const text = resultText(content);
      c.st.className = 'cst ' + (isError ? 'err' : 'ok');
      if (text && !(c.input && (c.input.old_string !== undefined || c.input.content !== undefined) && !isError)) c.out.textContent = text.slice(0, 6000) + (text.length > 6000 ? '\n…' : '');
      if (isError) c.el.open = true;
      mirror('  [' + c.k.textContent + '] ' + c.v.textContent + (isError ? ' (failed)' : '') + '\n');
    }
    function permissionCard(req) {
      const r = req.request || {};
      const [k, v] = toolLabel(r.tool_name, r.input);
      const card = el('div', 'cperm');
      card.append(el('div', 'micro', (agent === 'codex' ? 'Codex' : 'Claude') + ' wants to'), el('div', 'cpw', k + ' ' + v));
      const btns = el('div', 'abtns');
      const answer = (allow) => {
        const response = allow ? { behavior: 'allow', updatedInput: r.input } : { behavior: 'deny', message: 'The user declined this in ArkMax.' };
        window.pty.chatWrite(id, JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id, response } })).catch(() => {});
        card.replaceChildren(el('div', 'micro', (allow ? 'Allowed: ' : 'Declined: ') + k + ' ' + clip(v, 80)));
        card.classList.add('answered');
        setStatus(pane, 'running', '');
      };
      const yes = el('button', 'btn solid', 'Allow');
      yes.onclick = () => answer(true);
      const no = el('button', 'btn', 'Deny');
      no.onclick = () => answer(false);
      btns.append(yes, no);
      card.append(btns);
      add(card, true);
      setStatus(pane, 'input', 'Wants to ' + k + ' ' + clip(v, 60));
      mirror('\n[permission] ' + k + ' ' + v + '\n');
    }
    function finishTurn(meta, failed) {
      for (const p of parts.values()) if (p.kind === 'think') endThink(p);
      for (const c of cards.values()) if (!c.done) { c.done = true; c.st.className = 'cst ' + (failed ? 'err' : 'ok'); }
      if (meta) add(el('div', 'cmeta micro', meta));
      setRunning(false);
      setStatus(pane, failed ? 'input' : 'done', failed ? 'The turn failed' : '', true);
    }

    // ---------- Claude Code events ----------
    function claude(o) {
      if (o.type === 'system' && o.subtype === 'init') {
        if (o.session_id && o.session_id !== sessionId) { sessionId = o.session_id; pane.sessionId = sessionId; showSession(); }
        if (o.model) modelSel.title = 'Model: ' + o.model;
        return;
      }
      if (o.type === 'system' && o.subtype === 'thinking_tokens') { thinkTokens = o.estimated_tokens || thinkTokens; return; }
      if (o.type === 'stream_event') {
        const e = o.event || {};
        if (e.type === 'message_start') { curMsg = (e.message && e.message.id) || o.uuid; return; }
        const key = curMsg + ':' + e.index;
        if (e.type === 'content_block_start') {
          const b = e.content_block || {};
          if (b.type === 'text') textPart(key, b.text || '');
          else if (b.type === 'thinking') thinkPart(key, b.thinking || '');
          else if (b.type === 'tool_use') { const c = toolCard(b.id, b.name, null); c.json = ''; parts.set(key, { kind: 'tool', id: b.id }); }
        } else if (e.type === 'content_block_delta') {
          const d = e.delta || {};
          const p = parts.get(key);
          if (d.type === 'text_delta' && p) textPart(key, p.text + d.text);
          else if (d.type === 'thinking_delta' && p && d.thinking) thinkPart(key, p.text + d.thinking);
          else if (d.type === 'input_json_delta' && p && p.kind === 'tool') { const c = cards.get(p.id); if (c) c.json = (c.json || '') + (d.partial_json || ''); }
        } else if (e.type === 'content_block_stop') {
          const p = parts.get(key);
          if (p && p.kind === 'think') endThink(p);
          if (p && p.kind === 'tool') { const c = cards.get(p.id); try { toolCard(p.id, c.name, JSON.parse(c.json || '{}')); } catch { /* the full message follows */ } }
          if (p && p.kind === 'text') mirror(p.text + '\n');
        }
        return;
      }
      if (o.type === 'assistant' && o.message) { // the complete message: fills in anything that did not stream
        (o.message.content || []).forEach((b, i) => {
          const key = o.message.id + ':' + i;
          if (b.type === 'text' && !parts.has(key)) { textPart(key, b.text); mirror(b.text + '\n'); }
          if (b.type === 'tool_use') toolCard(b.id, b.name, b.input);
          if (b.type === 'thinking' && !parts.has(key)) endThink(thinkPart(key, b.thinking));
        });
        return;
      }
      if (o.type === 'user' && o.message && Array.isArray(o.message.content)) {
        for (const b of o.message.content) if (b.type === 'tool_result') toolResult(b.tool_use_id, b.content, b.is_error);
        return;
      }
      if (o.type === 'control_request' && o.request && o.request.subtype === 'can_use_tool') { permissionCard(o); return; }
      if (o.type === 'result') {
        if (o.session_id && o.session_id !== sessionId) { sessionId = o.session_id; pane.sessionId = sessionId; showSession(); }
        const secs = ((o.duration_ms || (Date.now() - turnStart)) / 1000).toFixed(1);
        const cost = typeof o.total_cost_usd === 'number' ? ' · $' + o.total_cost_usd.toFixed(3) : '';
        const failed = o.is_error || (o.subtype && o.subtype !== 'success');
        if (failed && o.result) note(String(o.result), 'err');
        finishTurn(secs + 's' + cost + (o.num_turns ? ' · ' + o.num_turns + ' steps' : ''), failed);
      }
    }

    // ---------- Codex events ----------
    function codex(o) {
      if (o.type === 'thread.started' && o.thread_id) { sessionId = o.thread_id; pane.sessionId = sessionId; showSession(); return; }
      if (o.type === 'turn.completed') {
        const u = o.usage || {};
        finishTurn(((Date.now() - turnStart) / 1000).toFixed(1) + 's' + (u.output_tokens ? ' · ' + (u.input_tokens + u.output_tokens).toLocaleString() + ' tokens' : ''), false);
        return;
      }
      if (o.type === 'turn.failed') { note((o.error && o.error.message) || 'The turn failed', 'err'); finishTurn('', true); return; }
      if (o.type === 'error') { note(o.message || 'Codex error', 'err'); return; }
      const it = o.item;
      if (!it) return;
      const done = o.type === 'item.completed';
      if (it.type === 'agent_message' && done) { textPart('cx:' + it.id, it.text || ''); mirror((it.text || '') + '\n'); }
      else if (it.type === 'reasoning') { const p = thinkPart('cx:' + it.id, it.text || ''); if (done) endThink(p); }
      else if (it.type === 'command_execution') {
        // Codex wraps every command as "...\powershell.exe" [-NoProfile] -Command '<cmd>': show just <cmd>
        const cmd = String(it.command || '').replace(/^"?[^"]*?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+/i, '').replace(/^'([\s\S]*)'$/, '$1');
        const c = toolCard(it.id, 'Bash', { command: cmd });
        if (done || it.status === 'completed' || it.status === 'failed') toolResult(it.id, it.aggregated_output || '', it.status === 'failed' || (it.exit_code !== undefined && it.exit_code !== 0 && it.exit_code !== null));
        else c.out.textContent = it.aggregated_output || '';
      } else if (it.type === 'file_change') {
        const changes = it.changes || [];
        toolCard(it.id, 'Edit', { file_path: changes.map((c) => base(c.path)).join(', ') });
        if (done) toolResult(it.id, changes.map((c) => c.kind + ' ' + c.path).join('\n'), it.status === 'failed');
      } else if (it.type === 'mcp_tool_call') {
        toolCard(it.id, (it.server ? it.server + '.' : '') + (it.tool || 'tool'), it.arguments || {});
        if (done) toolResult(it.id, it.result ? JSON.stringify(it.result).slice(0, 4000) : (it.error ? JSON.stringify(it.error) : ''), it.status === 'failed');
      } else if (it.type === 'web_search') {
        toolCard(it.id, 'WebSearch', { query: it.query || '' });
        if (done) toolResult(it.id, '', false);
      } else if (it.type === 'todo_list') {
        const c = toolCard(it.id, 'TodoWrite', { todos: it.items || [] });
        c.out.textContent = (it.items || []).map((t) => (t.completed ? '☑ ' : '☐ ') + t.text).join('\n');
        if (done) { c.done = true; c.st.className = 'cst ok'; }
      } else if (it.type === 'error' && done) {
        if (!/service tier/i.test(it.message || '')) note(it.message || 'error', 'err');
      }
    }

    // ---------- earlier messages when continuing a session ----------
    async function loadHistory() {
      if (!sessionId) return;
      let rows = [];
      try { rows = await window.pty.chatHistory(agent, sessionId); } catch { /* none */ }
      if (!rows.length) return;
      empty.remove();
      ct.append(el('div', 'cdiv micro', 'earlier in this session'));
      let n = 0;
      for (const o of rows) {
        n++;
        if (agent === 'claude') {
          const c = o.message && o.message.content;
          if (o.type === 'user') {
            if (typeof c === 'string') userBubble(c, [], true);
            else if (Array.isArray(c)) {
              const t = c.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
              if (t && !t.startsWith('<')) userBubble(t, [], true);
              for (const b of c) if (b.type === 'tool_result') toolResult(b.tool_use_id, b.content, b.is_error);
            }
          } else if (Array.isArray(c)) {
            c.forEach((b, i) => {
              if (b.type === 'text' && b.text) textPart('h' + n + ':' + i, b.text, true);
              if (b.type === 'tool_use') toolCard(b.id, b.name, b.input, true);
            });
          }
        } else {
          const p = o.payload || {};
          if (p.type === 'message') {
            const t = (p.content || []).map((x) => x.text || '').join('\n');
            if (!t || t.startsWith('<') || /^#\s*AGENTS\.md/i.test(t)) continue;
            if (p.role === 'user') userBubble(t, [], true); else if (p.role === 'assistant') textPart('h' + n, t, true);
          } else if (p.type === 'function_call') {
            let args = {};
            try { args = JSON.parse(p.arguments || '{}'); } catch { /* raw */ }
            const cmd = Array.isArray(args.command) ? args.command.join(' ') : args.command || args.cmd || p.arguments || '';
            toolCard(p.call_id || 'h' + n, 'Bash', { command: String(cmd) }, true);
          } else if (p.type === 'function_call_output') toolResult(p.call_id, typeof p.output === 'string' ? p.output : JSON.stringify(p.output), false);
        }
      }
      for (const c of cards.values()) if (!c.done) { c.done = true; c.st.className = 'cst ok'; }
      ct.append(el('div', 'cdiv micro', 'now'));
      scroll(true);
    }

    // ---------- process ----------
    async function start() {
      if (agent !== 'claude' || alive) return;
      errText = '';
      await window.pty.chatStartClaude(id, cwd, sessionId, model, mode);
      alive = true;
    }
    async function restart() {
      if (running) return;
      await window.pty.chatStop(id);
      alive = false;
      await start();
      note('Restarted with ' + (modelSel.selectedOptions[0] || {}).textContent + ' · ' + (modeSel.selectedOptions[0] || {}).textContent);
    }

    async function blocksFor(files) {
      const blocks = [];
      const other = [];
      for (const f of files) {
        if (IMG.test(f) || PDF.test(f)) {
          try {
            const r = await window.pty.fsRead(f);
            if (r.b64) { blocks.push({ type: IMG.test(f) ? 'image' : 'document', source: { type: 'base64', media_type: r.mime, data: r.b64 } }); continue; }
          } catch { /* fall back to the path */ }
        }
        other.push(f);
      }
      return { blocks, other };
    }

    async function send(text, files) {
      text = String(text || '').trim();
      files = files || [];
      if ((!text && !files.length) || running) return;
      userBubble(text, files);
      mirror('\n> ' + text + (files.length ? '  [' + files.map(base).join(', ') + ']' : '') + '\n');
      pane.lastPrompt = text.slice(0, 300) || pane.lastPrompt;
      if (text) learnName(pane, text, false);
      setRunning(true);
      try {
        if (agent === 'claude') {
          const { blocks, other } = await blocksFor(files);
          const t = text + (other.length ? '\n\nAttached files:\n' + other.map((f) => '- ' + f).join('\n') : '');
          const content = [...blocks, ...(t ? [{ type: 'text', text: t }] : [])];
          if (!alive) await start();
          await window.pty.chatWrite(id, JSON.stringify({ type: 'user', message: { role: 'user', content } }));
        } else {
          const imgs = files.filter((f) => IMG.test(f));
          const other = files.filter((f) => !IMG.test(f));
          const prompt = (text || 'See the attached files.') + (other.length ? '\n\nAttached files:\n' + other.map((f) => '- ' + f).join('\n') : '');
          await window.pty.chatCodexTurn(id, cwd, sessionId, prompt, imgs, mode);
        }
      } catch (e) {
        note(String(e), 'err');
        finishTurn('', true);
      }
    }

    function stop() {
      if (!running) return;
      if (agent === 'claude' && alive) {
        window.pty.chatWrite(id, JSON.stringify({ type: 'control_request', request_id: 'stop-' + Date.now(), request: { subtype: 'interrupt' } })).catch(() => {});
        setTimeout(() => { if (running) { window.pty.chatStop(id); } }, 3000);
      } else window.pty.chatStop(id);
      note('Stopped');
    }

    // ---------- composer ----------
    function fileChip(path, removable) {
      const c = el('span', 'cchip');
      if (IMG.test(path)) {
        const img = el('img');
        window.pty.fsRead(path).then((r) => { if (r.b64) img.src = 'data:' + r.mime + ';base64,' + r.b64; }).catch(() => {});
        c.append(img);
      }
      c.append(el('span', null, base(path)));
      c.title = path;
      if (removable) {
        const x = el('button', 'cx', '×');
        x.onclick = () => { attachments = attachments.filter((a) => a !== path); drawAtts(); };
        c.append(x);
      } else c.onclick = () => preview(path);
      return c;
    }
    function drawAtts() {
      atts.replaceChildren(...attachments.map((a) => fileChip(a, true)));
      atts.classList.toggle('on', attachments.length > 0);
    }
    function attach(paths) {
      for (const p of paths || []) if (!attachments.includes(p)) attachments.push(p);
      drawAtts();
      ta.focus();
    }
    const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 220) + 'px'; };
    ta.addEventListener('input', grow);
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
      if (e.key === 'Escape' && running) { e.preventDefault(); stop(); }
    });
    ta.addEventListener('paste', async (e) => {
      const hasFiles = [...(e.clipboardData?.items || [])].some((i) => i.kind === 'file');
      if (!hasFiles) return;
      e.preventDefault();
      const c = await window.pty.clipRead();
      if (c && c.files) attach(c.files);
    });
    ta.addEventListener('focus', () => focusPane(pane));
    function submit() {
      if (running) return;
      const text = ta.value;
      const files = attachments;
      if (!text.trim() && !files.length) return;
      ta.value = '';
      attachments = [];
      drawAtts();
      grow();
      send(text, files);
    }
    go.onclick = () => (running ? stop() : submit());
    plus.onclick = async () => attach(await window.pty.pickFiles(cwd));

    // ---------- files panel + preview ----------
    let treeDrawn = false;
    filesBtn.onclick = () => {
      const on = !root.classList.contains('files');
      root.classList.toggle('files', on);
      filesBtn.classList.toggle('on', on);
      if (on && !treeDrawn) { treeDrawn = true; cf.replaceChildren(el('div', 'micro cfh', UI.shortPath(cwd, host.home))); branch(cwd, cf, 0); }
    };
    async function branch(dir, into, depth) {
      let items = [];
      try { items = await window.pty.fsList(dir); } catch { return; }
      for (const it of items) {
        const r = el('div', 'cfr' + (it.dir ? ' dir' : ''), it.name);
        r.style.paddingLeft = 10 + depth * 14 + 'px';
        into.append(r);
        if (it.dir) {
          const kids = el('div', 'cfk');
          into.append(kids);
          r.onclick = () => {
            const open = !r.classList.contains('open');
            r.classList.toggle('open', open);
            if (open && !kids.childElementCount) branch(it.path, kids, depth + 1);
            kids.style.display = open ? '' : 'none';
          };
        } else r.onclick = () => preview(it.path);
      }
    }
    async function preview(path) {
      const box = el('div', 'cprev');
      const head = el('div', 'cph');
      const att = el('button', 'btn solid', 'Attach');
      att.onclick = () => { attach([path]); box.remove(); };
      const close = el('button', 'btn', 'Close');
      close.onclick = () => box.remove();
      head.append(el('b', null, base(path)), el('span', 'micro', UI.shortPath(path, host.home)), att, close);
      const bodyEl = el('div', 'cpb', 'Loading…');
      box.append(head, bodyEl);
      root.append(box);
      try {
        const r = await window.pty.fsRead(path);
        if (r.b64 && r.mime.startsWith('image/')) { const img = el('img'); img.src = 'data:' + r.mime + ';base64,' + r.b64; bodyEl.replaceChildren(img); }
        else if (r.text !== undefined) bodyEl.replaceChildren(el('pre', null, r.text + (r.cut ? '\n… (first 512 KB)' : '')));
        else bodyEl.textContent = 'No preview for this file type.';
      } catch (e) { bodyEl.textContent = String(e); }
    }

    // ---------- wiring ----------
    const view = {
      el: root,
      get sessionId() { return sessionId; },
      get running() { return running; },
      line(l) {
        let o;
        try { o = JSON.parse(l); } catch { return; }
        if (agent === 'claude') claude(o); else codex(o);
      },
      stderr(t) { errText = (errText + t).slice(-4000); },
      exit(code) {
        alive = false;
        if (running) {
          const msg = errText.split('\n').map((s) => s.trim()).filter((s) => s && !/Reading additional input|approval|reviewer|To review|To change|To disable|resume`|^- /i.test(s)).slice(-3).join('\n');
          if (code && code !== 0) note((agent === 'codex' ? 'Codex' : 'Claude Code') + ' stopped (exit ' + code + ')' + (msg ? ': ' + msg : ''), 'err');
          finishTurn('', !!code);
        }
      },
      input(d) { // keystrokes from the phone or `arkmax send`: Enter sends what was typed
        for (const ch of String(d).replace(/\x1b\[20[01]~/g, '')) {
          if (ch === '\r' || ch === '\n') { const t = ta.value; ta.value = ''; grow(); if (t.trim()) send(t, []); }
          else if (ch === '\x7f' || ch === '\b') ta.value = ta.value.slice(0, -1);
          else if (ch === '\x03') stop();
          else if (ch >= ' ') ta.value += ch;
        }
      },
      attach,
      send,
      focus() { ta.focus(); },
      close() { views.delete(id); window.pty.chatClose(id).catch(() => {}); },
    };
    views.set(id, view);
    loadHistory();
    if (agent === 'claude') start().catch((e) => note(String(e), 'err'));
    return view;
  }

  window.ArkChat = { create, supports: (agent) => agent === 'claude' || agent === 'codex' };
})();
