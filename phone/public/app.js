'use strict';
// CliDeck phone page. No framework: a session map kept current over
// Server-Sent Events, and two views (list, session) chosen by the URL hash.

const $ = (selector) => document.querySelector(selector);
const state = {
  sessions: new Map(), turns: [], turnsFor: null, loadingTurns: false,
  source: null, connected: false, paired: true, me: null, choosing: false,
  view: stored('view') === 'terminal' ? 'terminal' : 'chat', wrap: stored('wrap') === '1',
  term: null, // { id, source, lines, cols, message }
};
// View preferences are optional: a browser that blocks storage uses the defaults.
function stored(key) { try { return localStorage.getItem(key); } catch { return null; } }
function store(key, value) { try { localStorage.setItem(key, value); } catch {} }
const ORDER = { 'needs-you': 0, working: 1, idle: 2, unknown: 3, stopped: 4 };
const STATUS_TEXT = { 'needs-you': 'Needs you', working: 'Working', idle: 'Idle', unknown: 'Status not known yet', stopped: 'Stopped' };

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

function ago(at) {
  if (!at) return '';
  const seconds = Math.max(0, (Date.now() - at) / 1000);
  if (seconds < 60) return 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

let toastTimer = null;
function toast(text) {
  const node = $('#toast');
  node.textContent = text; node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 3500);
}

async function api(path, body) {
  const options = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const response = await fetch(path, { credentials: 'same-origin', ...options });
  let data = {};
  try { data = await response.json(); } catch {}
  if (response.status === 401 && data.pair) unpaired();
  if (!response.ok) throw Object.assign(new Error(data.error || `Request failed (${response.status}).`), { status: response.status, data });
  return data;
}

// ---- live updates ---------------------------------------------------------

function connect() {
  if (state.source || !state.paired || document.hidden) return;
  const source = new EventSource('/events');
  state.source = source;
  source.addEventListener('open', () => { state.connected = true; renderConn(); });
  source.addEventListener('error', async () => {
    state.connected = false; renderConn();
    if (source.readyState === EventSource.CLOSED) {
      state.source = null;
      try { await api('/api/me'); setTimeout(connect, 3000); } catch {}
    }
  });
  source.addEventListener('snapshot', (event) => {
    const { sessions } = JSON.parse(event.data);
    state.sessions = new Map(sessions.map((row) => [row.id, row]));
    if (currentId()) loadTurns(currentId());
    render();
  });
  source.addEventListener('session', (event) => {
    const row = JSON.parse(event.data);
    const before = state.sessions.get(row.id);
    const wasLive = before?.live;
    state.sessions.set(row.id, row);
    // A session opened before its row arrived (just started from the phone) is drawn in full.
    if (currentId() === row.id && !before) { render(); if (state.view === 'terminal') openTerm(row.id); return; }
    if (currentId() === row.id) {
      renderSessionDock();
      if (wasLive !== row.live) { if (row.live) closeTerm(); renderTerm(true); }
      // The chat's "Working…" note follows the session's status and its request.
      if (state.view === 'chat' && showsWorking(before) !== showsWorking(row)) renderChat(true);
    }
    else if (!currentId()) renderList();
  });
  source.addEventListener('removed', (event) => {
    state.sessions.delete(JSON.parse(event.data).id);
    render();
  });
  source.addEventListener('turn', (event) => {
    const turn = JSON.parse(event.data);
    if (turn.sessionId !== currentId() || state.turnsFor !== turn.sessionId) return;
    const last = state.turns[state.turns.length - 1];
    if (!last || last.role !== turn.role || last.text !== turn.text) state.turns.push({ role: turn.role, text: turn.text });
    renderChat(true);
  });
  source.addEventListener('draft', (event) => {
    const draft = JSON.parse(event.data);
    const row = state.sessions.get(draft.sessionId);
    if (row) row.draft = { requestId: draft.requestId, text: draft.text };
    if (draft.sessionId === currentId()) renderChat(true);
  });
  source.addEventListener('request', (event) => {
    const request = JSON.parse(event.data);
    const row = state.sessions.get(request.sessionId);
    const wasWorking = showsWorking(row);
    if (row) row.request = request;
    if (request.sessionId === currentId()) {
      renderSessionDock();
      if (state.view === 'chat' && wasWorking !== showsWorking(row)) renderChat(true);
    }
  });
}

// Forget everything shown from the computer once this phone is no longer paired.
function unpaired() {
  state.paired = false;
  disconnect();
  state.sessions = new Map(); state.turns = []; state.turnsFor = null;
  if (currentId()) history.replaceState(null, '', '#/');
  render();
}

function disconnect() {
  closeTerm();
  if (state.source) state.source.close();
  state.source = null; state.connected = false; renderConn();
}

// Close the stream while the page is hidden. The computer then knows nobody is
// looking and sends push notifications instead.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) disconnect();
  else { connect(); if (currentId()) { loadTurns(currentId()); if (state.view === 'terminal') openTerm(currentId()); } }
});
window.addEventListener('pagehide', disconnect);

// ---- routing --------------------------------------------------------------

function isNewPage() { return location.hash === '#/new'; }

function currentId() {
  const match = /^#\/s\/([a-zA-Z0-9-]+)$/.exec(location.hash);
  return match ? match[1] : null;
}

window.addEventListener('hashchange', () => {
  const id = currentId();
  if (state.term && state.term.id !== id) closeTerm();
  if (id) loadTurns(id); else { state.turns = []; state.turnsFor = null; }
  render();
});

async function loadTurns(id) {
  state.loadingTurns = true;
  try {
    const data = await api(`/api/sessions/${id}/turns?count=60`);
    if (currentId() !== id) return;
    state.turns = data.turns || []; state.turnsFor = id;
    if (data.session) state.sessions.set(id, data.session);
  } catch (error) {
    if (currentId() === id) { state.turns = []; state.turnsFor = id; toast(error.message); }
  } finally {
    state.loadingTurns = false;
    if (currentId() === id) { renderChat(false); renderSessionDock(); }
  }
}

// ---- rendering ------------------------------------------------------------

function renderConn() {
  $('#conn').classList.toggle('on', state.connected);
  $('#conn').title = state.connected ? 'Live' : 'Reconnecting';
}

function render() {
  renderConn();
  const id = currentId();
  $('#back').hidden = !(id || isNewPage()) || !state.paired;
  $('#menu-button').hidden = !state.paired;
  // The new-session form is built once per visit, so live updates do not reset it.
  if (!isNewPage() || !state.paired) state.newForm = null;
  if (!state.paired) return renderPair();
  if (id) return renderSession(id);
  if (isNewPage()) return state.newForm ? undefined : renderNew();
  return renderList();
}

function renderPair() {
  $('#title-text').textContent = 'CliDeck'; $('#subtitle').textContent = '';
  const input = el('input', { inputmode: 'text', autocomplete: 'one-time-code', autocapitalize: 'characters', maxlength: '12', placeholder: 'CODE', 'aria-label': 'Pairing code' });
  const error = el('div', { class: 'error', role: 'alert' });
  const button = el('button', { class: 'primary', type: 'submit' }, 'Pair');
  const form = el('form', { class: 'pair', onsubmit: async (event) => {
    event.preventDefault();
    button.disabled = true; error.textContent = '';
    try {
      await api('/api/pair', { code: input.value, name: navigator.userAgentData?.platform || 'Phone' });
      state.paired = true; await start();
    } catch (failure) { error.textContent = failure.message; }
    finally { button.disabled = false; }
  } },
  el('h1', {}, 'Pair this phone'),
  el('p', {}, 'On the computer, run clideck phone/pair, or press Pair a phone in the Phone plugin settings. Enter the code it shows.'),
  input, button, error);
  $('#view').replaceChildren(form);
  input.focus();
}

function sortedSessions() {
  return [...state.sessions.values()].sort((a, b) =>
    (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || (b.lastAt || 0) - (a.lastAt || 0) || a.name.localeCompare(b.name));
}

function renderList() {
  if (currentId() || isNewPage() || !state.paired) return;
  $('#title-text').textContent = 'CliDeck';
  const needs = [...state.sessions.values()].filter((row) => row.status === 'needs-you').length;
  const working = [...state.sessions.values()].filter((row) => row.status === 'working').length;
  $('#subtitle').textContent = state.sessions.size ? [needs && `${needs} need you`, working && `${working} working`].filter(Boolean).join(' · ') || 'All quiet' : '';
  document.title = needs ? `(${needs}) CliDeck` : 'CliDeck';
  const newButton = el('button', { class: 'new-session', onclick: () => { location.hash = '#/new'; } }, '+ New session');
  if (!state.sessions.size) {
    $('#view').replaceChildren(el('div', { class: 'empty' }, state.connected ? 'No sessions yet.' : 'Connecting…'), newButton);
    return;
  }
  // Group by project; a project's position follows its most urgent session.
  const groups = new Map();
  for (const row of sortedSessions()) {
    const key = row.project?.name || 'No project';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const list = el('div', { class: 'list' }, newButton);
  for (const [name, rows] of groups) {
    list.append(el('div', { class: 'group' }, name));
    for (const row of rows) {
      const line = row.status === 'needs-you' ? `Needs you: ${firstLine(row.prompt?.context) || 'approval prompt'}`
        : row.last ? `${row.last.role === 'user' ? 'You: ' : ''}${row.last.text}` : STATUS_TEXT[row.status];
      list.append(el('button', { class: `row${row.status === 'needs-you' ? ' needs' : ''}`, onclick: () => { location.hash = `#/s/${row.id}`; } },
        el('span', { class: `dot ${row.status}`, title: STATUS_TEXT[row.status] }),
        el('span', { class: 'name' }, row.name, el('span', { class: 'tag' }, row.agent)),
        el('span', { class: 'when' }, row.status === 'working' ? 'working' : ago(row.lastAt)),
        el('span', { class: 'line' }, line)));
    }
  }
  const previous = $('.list');
  const scroll = previous ? previous.scrollTop : 0;
  $('#view').replaceChildren(list);
  list.scrollTop = scroll;
}

// ---- new session ------------------------------------------------------------

async function renderNew() {
  const visit = {};
  state.newForm = visit;
  const current = () => state.paired && isNewPage() && state.newForm === visit;
  $('#title-text').textContent = 'New session'; $('#subtitle').textContent = '';
  document.title = 'New session · CliDeck';
  $('#view').replaceChildren(el('div', { class: 'empty' }, 'Loading…'));
  let options;
  try { options = await api('/api/new-session'); }
  // On an error or an empty list, the next live update tries again.
  catch (error) { if (current()) { $('#view').replaceChildren(el('div', { class: 'empty' }, error.message)); state.newForm = null; } return; }
  if (!current()) return;
  if (!options.projects?.length) {
    $('#view').replaceChildren(el('div', { class: 'empty' }, 'CliDeck has no projects yet. Add one at the desk first.'));
    state.newForm = null;
    return;
  }
  const last = { agent: stored('new-agent'), project: stored('new-project') };
  const select = (label, items, chosen) => {
    const node = el('select', { 'aria-label': label },
      ...items.map((item) => el('option', { value: item.id, ...(item.id === chosen && { selected: '' }) }, item.name)));
    return node;
  };
  const agent = select('Agent', options.agents, last.agent);
  const project = select('Project', options.projects, last.project);
  const name = el('input', { type: 'text', maxlength: '80', placeholder: 'Name (optional)', 'aria-label': 'Name', autocomplete: 'off' });
  const error = el('div', { class: 'error', role: 'alert' });
  // One start at a time for the whole page, even if the form is left and reopened.
  const button = el('button', { class: 'primary', type: 'submit', disabled: state.starting }, state.starting ? 'Starting…' : 'Start session');
  const form = el('form', { class: 'new', onsubmit: async (event) => {
    event.preventDefault();
    if (state.starting) return;
    state.starting = true; button.disabled = true; error.textContent = '';
    try {
      const data = await api('/api/sessions', { provider: agent.value, projectId: project.value, name: name.value });
      store('new-agent', agent.value); store('new-project', project.value);
      // If the form was left meanwhile, the new session just appears in the list.
      if (current()) { state.view = 'chat'; store('view', 'chat'); location.replace(`#/s/${data.session.id}`); }
    } catch (failure) { if (current()) error.textContent = failure.message; }
    finally { state.starting = false; button.disabled = false; button.textContent = 'Start session'; }
  } },
  el('label', {}, 'Agent', agent),
  el('label', {}, 'Project', project),
  el('label', {}, 'Name', name),
  el('p', { class: 'hint' }, 'It starts in the project\'s folder, sized for the desk.'),
  button, error);
  $('#view').replaceChildren(form);
}

function firstLine(text) {
  return String(text || '').split('\n').map((line) => line.trim()).filter(Boolean).pop() || '';
}

// Plain text with ``` fences shown as code blocks.
function richText(text) {
  const parts = String(text || '').split(/```[^\n]*\n?/);
  return parts.map((part, index) => index % 2 ? el('pre', {}, part.replace(/\n$/, '')) : part.trim() ? el('p', {}, part.trim()) : null);
}

function renderSession(id) {
  const row = state.sessions.get(id);
  $('#title-text').textContent = row ? row.name : 'Session';
  const tabs = el('div', { class: 'tabs', id: 'tabs' });
  const chat = el('div', { class: 'chat', id: 'chat' });
  const term = el('div', { class: 'term', id: 'term' });
  const dock = el('div', { class: 'dock', id: 'dock' }, el('div', { id: 'dock-status' }), el('div', { id: 'composer' }));
  $('#view').replaceChildren(tabs, chat, term, dock);
  renderTabs();
  renderChat(false);
  renderTerm(false);
  renderSessionDock();
}

// ---- live terminal ----------------------------------------------------------

function setView(view) {
  state.view = view; store('view', view);
  renderTabs();
  if (view === 'chat') { closeTerm(); renderChat(false); }
  else renderTerm(false);
}

function renderTabs() {
  const id = currentId();
  const tabs = $('#tabs');
  if (!id || !tabs) return;
  const terminal = state.view === 'terminal';
  tabs.replaceChildren(
    el('button', { class: terminal ? '' : 'on', 'aria-pressed': String(!terminal), onclick: () => setView('chat') }, 'Chat'),
    el('button', { class: terminal ? 'on' : '', 'aria-pressed': String(terminal), onclick: () => setView('terminal') }, 'Terminal'),
    terminal ? el('button', { class: 'esc', 'aria-label': 'Press Esc in the terminal', onclick: () => pressEscape(id) }, 'Esc') : '',
    terminal ? el('button', { class: `wrap${state.wrap ? ' on' : ''}`, 'aria-pressed': String(state.wrap), onclick: () => {
      state.wrap = !state.wrap; store('wrap', state.wrap ? '1' : '0'); renderTabs(); renderTerm(true);
    } }, 'Wrap') : '');
  $('#chat').hidden = terminal;
  $('#term').hidden = !terminal;
}

// Esc cancels a question the phone cannot answer. The server asks for a
// confirmation when Esc could interrupt a working agent.
async function pressEscape(id) {
  try {
    let result = await api(`/api/sessions/${id}/key`, { key: 'escape' });
    if (!result.ok && result.confirm) {
      if (!confirm(result.confirm)) return;
      result = await api(`/api/sessions/${id}/key`, { key: 'escape', confirmed: true });
    }
    if (result.ok) toast('Esc pressed.');
  } catch (error) { toast(error.message); }
}

function openTerm(id) {
  if (document.hidden || !state.paired) return;
  if (state.term?.id === id && state.term.source) return;
  closeTerm();
  const source = new EventSource(`/api/sessions/${id}/screen`);
  const term = { id, source, lines: null, cols: 0, message: '' };
  state.term = term;
  source.addEventListener('screen', (event) => {
    const view = JSON.parse(event.data);
    term.lines = view.lines; term.cols = view.cols; term.message = '';
    if (view.ended) { term.message = 'The session stopped.'; source.close(); term.source = null; }
    if (currentId() === id) renderTerm(true);
  });
  source.addEventListener('error', () => {
    if (source.readyState !== EventSource.CLOSED) { term.message = 'Reconnecting…'; }
    else { term.source = null; term.message = 'The live terminal is not available for this session.'; }
    if (currentId() === id) renderTerm(true);
  });
}

function closeTerm() {
  if (state.term?.source) state.term.source.close();
  state.term = null;
}

function renderTerm(keepPosition) {
  const id = currentId();
  const holder = $('#term');
  if (!id || !holder || state.view !== 'terminal') return;
  const row = state.sessions.get(id);
  if (row && !row.live) { closeTerm(); holder.replaceChildren(el('div', { class: 'note' }, 'The session is not running.')); return; }
  if (!state.term || state.term.id !== id) openTerm(id);
  const term = state.term;
  const atBottom = holder.scrollHeight - holder.scrollTop - holder.clientHeight < 40;
  const children = [];
  if (term?.message) children.push(el('div', { class: 'note' }, term.message,
    term.source ? null : el('button', { class: 'retry', onclick: () => { closeTerm(); renderTerm(false); } }, 'Retry')));
  if (!term?.lines) children.push(el('div', { class: 'note' }, 'Connecting…'));
  else if (!term.lines.length) children.push(el('div', { class: 'note' }, 'Nothing printed since the Phone plugin started. This fills in when the session next prints.'));
  else children.push(el('pre', { class: state.wrap ? 'wrap' : '' }, term.lines.join('\n')));
  holder.replaceChildren(...children);
  if (!keepPosition || atBottom) holder.scrollTop = holder.scrollHeight;
}

function renderChat(keepPosition) {
  const id = currentId();
  const chat = $('#chat');
  if (!id || !chat) return;
  const atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
  const row = state.sessions.get(id);
  const children = [];
  if (state.turnsFor !== id) children.push(el('div', { class: 'note' }, 'Loading…'));
  else if (!state.turns.length) children.push(el('div', { class: 'note' }, 'No chat history yet.'));
  else children.push(el('div', { class: 'note' }, 'Your messages and the agent\'s final replies.'));
  for (const turn of state.turns) {
    children.push(el('div', { class: `msg ${turn.role}` }, ...richText(turn.text)));
  }
  if (row?.draft?.text) {
    children.push(el('div', { class: 'msg draft' }, el('div', { class: 'label' }, 'Writing…'), ...richText(row.draft.text)));
  } else if (showsWorking(row)) {
    children.push(el('div', { class: 'note' }, 'Working…'));
  }
  chat.replaceChildren(...children);
  if (!keepPosition || atBottom) chat.scrollTop = chat.scrollHeight;
}

function showsWorking(row) {
  if (!row?.live || row.status === 'needs-you') return false;
  return row.status === 'working' || row.request?.state === 'working';
}

const REQUEST_TEXT = {
  queued: 'Waiting to send', sending: 'Sending…', sent: 'Sent', working: 'Agent is working on it',
  uncertain: 'Not confirmed', failed: 'Not sent', done: '',
};

function renderSessionDock() {
  const id = currentId();
  const dock = $('#dock');
  if (!id || !dock) return;
  const row = state.sessions.get(id);
  if (!row) { dock.replaceChildren(el('div', { class: 'status-line warn' }, 'This session no longer exists.')); return; }
  // The session can arrive after the page opened it (just started from the phone): put the dock back.
  if (!$('#dock-status')) dock.replaceChildren(el('div', { id: 'dock-status' }), el('div', { id: 'composer' }));
  $('#title-text').textContent = row.name;
  $('#subtitle').textContent = `${row.agent} · ${row.project?.name || ''} · ${STATUS_TEXT[row.status]}`;
  const parts = [];

  if (row.prompt) {
    const card = el('div', { class: 'prompt' }, el('div', { class: 'question' }, row.prompt.context || 'The agent is asking:'));
    if (row.prompt.answerable) {
      card.append(el('div', { class: 'choices' }, row.prompt.choices.map((choice) =>
        el('button', { disabled: state.choosing, onclick: () => choose(row, choice) }, `${choice.value}. ${choice.label}`))));
    } else {
      card.append(el('div', { class: 'status-line warn' }, `Answer this prompt at the desk. ${row.provider === 'opencode' ? 'OpenCode answers can be turned on in the Phone plugin settings.' : ''}`));
    }
    parts.push(card);
  } else if (row.status === 'unknown' && row.live) {
    parts.push(el('div', { class: 'status-line' }, 'Status shows after the session\'s next update. Check at the desk if it may be waiting for you.'));
  }

  const request = row.request;
  if (request && request.state !== 'done' || request?.message && Date.now() - request.at < 5 * 60 * 1000) {
    const warn = ['uncertain', 'failed'].includes(request.state);
    parts.push(el('div', { class: `status-line${warn ? ' warn' : ''}` },
      [REQUEST_TEXT[request.state], request.message].filter(Boolean).join('. '),
      request.clearable ? el('button', { onclick: () => clearRequest(row, request) }, 'I checked, clear') : null));
  }

  $('#dock-status').replaceChildren(...parts);
  renderComposer(row);
}

// Built once per session view and only rebuilt when the session's mode changes,
// so live updates never interrupt typing (Android keyboards lose their place
// when the text box is replaced).
function renderComposer(row) {
  const holder = $('#composer');
  const mode = row.canPrompt ? (row.live ? 'live' : 'resume') : row.live ? 'none' : 'stopped';
  if (holder.dataset.mode === mode && holder.dataset.session === row.id) return;
  holder.dataset.mode = mode; holder.dataset.session = row.id;
  if (!row.canPrompt) {
    holder.className = 'status-line';
    holder.replaceChildren(mode === 'none' ? 'This agent does not take prompts from the phone.' : 'Start this session at the desk to message it.');
    return;
  }
  const saved = draftFor(row.id);
  const textarea = el('textarea', { rows: '1', placeholder: mode === 'live' ? 'Message' : 'Message (resumes the session)', 'aria-label': 'Message' });
  textarea.value = saved.text || '';
  const send = el('button', { class: 'primary', id: 'send', onclick: () => sendPrompt(row.id, textarea, send) }, saved.requestId ? 'Retry' : 'Send');
  textarea.addEventListener('input', () => {
    autosize(textarea);
    // Editing the text makes it a new prompt with a new ID.
    saveDraft(row.id, { text: textarea.value });
    send.textContent = 'Send';
  });
  holder.className = 'composer';
  holder.replaceChildren(textarea, send);
  autosize(textarea);
}

function autosize(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(textarea.scrollHeight + 2, window.innerHeight * 0.4)}px`;
}

// The unsent text and, once a send was attempted, its request ID. Keeping the
// ID means a retry after a network failure can never send the prompt twice.
function draftFor(id) {
  try { return JSON.parse(localStorage.getItem(`draft:${id}`)) || {}; } catch { return {}; }
}
function saveDraft(id, value) {
  if (!value.text) localStorage.removeItem(`draft:${id}`);
  else localStorage.setItem(`draft:${id}`, JSON.stringify(value));
}

// crypto.randomUUID only exists on HTTPS pages; plain HTTP on a LAN needs the fallback.
function newRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sendPrompt(id, textarea, button) {
  const text = textarea.value;
  if (!text.trim()) return;
  const row = { id };
  const saved = draftFor(row.id);
  const requestId = saved.requestId && saved.text === text ? saved.requestId : newRequestId();
  saveDraft(row.id, { text, requestId });
  button.disabled = true;
  try {
    const { request } = await api(`/api/sessions/${row.id}/prompt`, { requestId, text });
    if (request.state === 'failed') {
      // An earlier attempt with this ID was refused; keep the text for a fresh try.
      saveDraft(row.id, { text }); button.textContent = 'Send'; toast(request.message || 'Not sent.');
      const current = state.sessions.get(row.id);
      if (current) current.request = request;
      renderSessionDock();
      return;
    }
    saveDraft(row.id, {});
    textarea.value = ''; autosize(textarea); button.textContent = 'Send';
    const current = state.sessions.get(row.id);
    if (current) current.request = request;
    if (state.turnsFor === row.id && request.state !== 'queued') {
      const last = state.turns[state.turns.length - 1];
      if (!last || last.role !== 'user' || last.text !== text) state.turns.push({ role: 'user', text });
      renderChat(false);
    }
    renderSessionDock();
  } catch (error) {
    // Only the plugin's explicit refusal (409) means nothing was accepted. Any
    // other failure may have delivered it, so the ID is kept for the retry.
    if (error.status === 409) { saveDraft(row.id, { text }); toast(error.message); button.textContent = 'Send'; }
    else { toast('Could not confirm the computer got it. Press Retry; it will not send twice.'); button.textContent = 'Retry'; }
  } finally { button.disabled = false; }
}

async function choose(row, choice) {
  if (state.choosing) return;
  state.choosing = true; renderSessionDock();
  try {
    const result = await api(`/api/sessions/${row.id}/choose`, { promptId: row.prompt.id, value: choice.value });
    toast(result.message);
  } catch (error) {
    if (error.data?.session) state.sessions.set(row.id, error.data.session);
    toast(error.message);
  } finally { state.choosing = false; renderSessionDock(); }
}

async function clearRequest(row, request) {
  try {
    const result = await api(`/api/sessions/${row.id}/clear`, { requestId: request.id });
    const current = state.sessions.get(row.id);
    if (current) current.request = result.request;
    renderSessionDock();
  } catch (error) { toast(error.message); }
}

// ---- menu, notifications, pairing -----------------------------------------

function base64ToBytes(value) {
  const text = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

async function pushSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  const registration = await navigator.serviceWorker.ready;
  return registration.pushManager.getSubscription();
}

async function renderMenu() {
  const button = $('#push-toggle');
  // The access mode can change while the page is open.
  state.me = await api('/api/me').catch(() => state.me);
  $('#unpair').hidden = state.me?.pairing === false;
  $('#close-session').hidden = !currentId() || !state.sessions.has(currentId());
  if (!window.isSecureContext) { button.textContent = 'Notifications need HTTPS'; button.disabled = true; return; }
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) { button.textContent = 'Notifications not supported here'; button.disabled = true; return; }
  const subscription = await pushSubscription().catch(() => null);
  button.textContent = subscription ? 'Turn off notifications' : 'Turn on notifications';
}

async function togglePush() {
  try {
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    if (existing) {
      await api('/api/push/unsubscribe', { endpoint: existing.endpoint }).catch(() => {});
      await existing.unsubscribe();
      toast('Notifications off.');
    } else {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') { toast('Notifications are blocked for this site in the browser.'); return; }
      const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64ToBytes(state.me.vapidPublicKey) });
      await api('/api/push/subscribe', { subscription: subscription.toJSON() });
      toast('Notifications on.');
    }
  } catch (error) { toast(`Notifications: ${error.message}`); }
  renderMenu();
}

// Closing removes the session and its chat from CliDeck, as at the desk.
async function closeSession() {
  const id = currentId();
  const row = state.sessions.get(id);
  if (!row) return;
  const what = row.live ? 'This ends the agent and removes the session and its chat from CliDeck.' : 'This removes the session and its chat from CliDeck.';
  if (!confirm(`Close ${row.name}? ${what} It cannot be undone.`)) return;
  try {
    await api(`/api/sessions/${id}/close`, { name: row.name });
    toast(`Closed ${row.name}.`);
    if (currentId() === id) location.hash = '#/';
  } catch (error) { toast(error.message); }
}

async function unpair() {
  if (!confirm('Unpair this phone? You will need a new code to use it again.')) return;
  try { await api('/api/logout', {}); }
  catch (error) { if (error.status !== 401) { toast(error.message); return; } }
  const subscription = await pushSubscription().catch(() => null);
  if (subscription) await subscription.unsubscribe().catch(() => {});
  unpaired();
}

function setupChrome() {
  $('#back').addEventListener('click', () => { location.hash = '#/'; });
  $('#menu-button').addEventListener('click', (event) => {
    event.stopPropagation();
    const menu = $('#menu');
    menu.hidden = !menu.hidden;
    if (!menu.hidden) renderMenu();
  });
  document.addEventListener('click', (event) => { if (!$('#menu').contains(event.target)) $('#menu').hidden = true; });
  $('#push-toggle').addEventListener('click', () => { $('#menu').hidden = true; togglePush(); });
  $('#unpair').addEventListener('click', () => { $('#menu').hidden = true; unpair(); });
  $('#close-session').addEventListener('click', () => { $('#menu').hidden = true; closeSession(); });
  setInterval(() => { if (!currentId() && !document.hidden) renderList(); }, 30_000);
}

async function start() {
  try {
    state.me = await api('/api/me');
    state.paired = true;
  } catch (error) {
    if (error.status !== 401) toast(error.message);
    render();
    return;
  }
  render();
  connect();
  if (currentId()) loadTurns(currentId());
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
setupChrome();
start();
