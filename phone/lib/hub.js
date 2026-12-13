const { randomUUID, createHash } = require('node:crypto');

// Providers whose prompts go through submitRequest (native receipts, reply ownership).
// Every other agent with ask support goes through sendPrompt.
const RECEIPT_PROVIDERS = new Set(['claude-code', 'codex']);
const PROMPT_PROVIDERS = new Set(['claude-code', 'codex', 'opencode', 'gemini', 'pi', 'antigravity']);
const PROVIDER_NAMES = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', gemini: 'Gemini', pi: 'Pi', antigravity: 'Antigravity', shell: 'Shell' };
const RETRY_MS = 5000;
const QUEUE_LIMIT_MS = 10 * 60 * 1000;
const MAX_TEXT = 16000;
const MAX_REQUESTS = 200;
const MAX_SEEN_IDS = 2000;

const snippet = (text, max = 280) => {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};
// Prompts are pasted into a terminal: drop control characters (escape sequences
// could end the paste early and act as keystrokes), keeping newlines and tabs.
const cleanPrompt = text => String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
// Claude Code submits background-task completions as prompts made of
// <task-notification> blocks, and CliDeck records them as user turns.
// Hide each block that fills whole lines; text typed around it stays as typed.
const TASK_NOTICE = /^[ \t]*<task-notification>(?:(?!<\/?task-notification>)[\s\S])*<\/task-notification>[ \t]*(?:\r?\n|$)/gm;
const hideNotices = text => {
  const value = String(text || '');
  const hidden = value.replace(TASK_NOTICE, '');
  if (hidden === value) return value;
  return hidden.trim() ? hidden.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '') : '';
};
// A bounded read keeps the newest text, so the oldest turn can start partway
// through a notification. Drop that leading fragment.
const NOTICE_TAIL = /^(?:(?!<task-notification>)[\s\S])*?<\/task-notification>[ \t]*(?:\r?\n|$)/;
// Turns hidden this way still count against CliDeck's turn limit; read a few extra.
const HIDDEN_TURN_ALLOWANCE = 6;
// CliDeck reads Claude Code's in-progress reply off the terminal screen, so it
// carries tool calls and their output. The phone shows "Working…" instead.
const SCREEN_DRAFT_PROVIDERS = new Set(['claude-code']);
// Agents the phone can start: the ones that take prompts from the phone.
const CREATE_PROVIDERS = ['claude-code', 'codex', 'opencode'];
// The size CliDeck's own page gives a new session, used when no desk session shows a better one.
const DESK_SIZE = { cols: 120, rows: 40 };
// Narrower than this is a phone-sized terminal, not a desk one.
const MIN_DESK_COLS = 80;
const MAX_NAME = 80;
// Keys the phone can press in a terminal.
const KEYS = { escape: '\x1b' };
// CliDeck's desk names an unnamed session "Adjective Animal"; the phone does the same.
const ADJECTIVES = ['Blue', 'Amber', 'Coral', 'Sage', 'Golden', 'Silver', 'Crimson', 'Teal', 'Rose', 'Jade', 'Copper', 'Ivory', 'Mint', 'Violet', 'Slate', 'Rusty'];
const ANIMALS = ['Panda', 'Falcon', 'Fox', 'Wolf', 'Owl', 'Tiger', 'Otter', 'Eagle', 'Dolphin', 'Lynx', 'Hawk', 'Raven', 'Heron', 'Panther', 'Crane', 'Bison'];
const pick = (list, random) => list[Math.floor(random() * list.length) % list.length];
// CliDeck only treats a Claude Code session as ready (for prompts from the phone,
// clideck ask and monitors) after its first turn, so the phone gives each Claude
// Code session it starts this first prompt, typed into the terminal.
const FIRST_PROMPT = 'hi';
const FIRST_PROMPT_POLL_MS = 1000;
const FIRST_PROMPT_LIMIT_MS = 90 * 1000;
const ENTER_DELAY_MS = 300;
// The text of Claude Code's input box on the visible screen, when it is one
// line between two rule lines and starts with the prompt marker. Null otherwise.
function promptLine(lines) {
  const rows = (lines || []).filter(line => line.trim());
  const at = rows.findLastIndex(line => /^\s*[❯›](?:\s|$)/u.test(line));
  const rule = line => /^\s*─{10,}/u.test(line || '');
  return at >= 1 && rule(rows[at - 1]) && rule(rows[at + 1]) ? rows[at].replace(/^\s*[❯›]\s?/u, '').trim() : null;
}
// Ready when the input box is empty or shows Claude Code's own suggestion
// ('Try "…"'). Typed text, or a numbered choice such as the folder trust
// question, is not ready.
function readyForInput(lines) {
  const text = promptLine(lines);
  return text !== null && (text === '' || /^Try "[^"]*"$/.test(text));
}
// Status and menu events for a session not in the list yet are kept for when it arrives.
const MAX_EARLY = 50;
const notSubmitted = message => /^Session is unavailable|^Prompt was not accepted|^Prompt is invalid/.test(message);

// Tracks every CliDeck session and the phone's own prompt requests, answers
// approval prompts, and reports every change through onChange(kind, data).
class Hub {
  constructor(api, { store, onChange = () => {}, onAttention = () => {}, now = Date.now, timers = { setTimeout, clearTimeout }, random = Math.random }) {
    this.api = api; this.store = store; this.onChange = onChange; this.onAttention = onAttention;
    this.random = random;
    this.screenLines = () => null; // set by the server: the plugin's copy of a session's screen
    this.reserved = new Set(); // generated names of sessions still being started
    this.early = new Map(); // session id -> { status, menu } events that came before the session was listed
    this.now = now; this.timers = timers;
    this.sessions = new Map(); // id -> tracked session
    this.projects = [];
    this.closed = false;
    this.timer = null;
    this.working = false;
    if (!Array.isArray(store.value.requests)) store.value.requests = [];
    if (!Array.isArray(store.value.seenIds)) store.value.seenIds = [];
  }

  get requests() { return this.store.value.requests; }
  get seenIds() { return this.store.value.seenIds; }

  async start() {
    await this.refresh();
    await this.recoverRequests();
    await this.seedLastMessages();
    this.schedule(0);
  }

  close() {
    this.closed = true;
    this.timers.clearTimeout(this.timer);
  }

  // ---- sessions -----------------------------------------------------------

  async refresh() {
    const [snapshots, projects] = await Promise.all([this.api.getSessions(), this.api.getProjects()]);
    this.projects = Array.isArray(projects) ? projects : [];
    const seen = new Set();
    for (const snap of snapshots) {
      seen.add(snap.sessionId);
      const existing = this.sessions.get(snap.sessionId);
      const tracked = existing || { id: snap.sessionId, status: 'unknown', prompt: null, last: null, draft: null };
      Object.assign(tracked, {
        name: String(snap.name || snap.sessionId), provider: String(snap.provider || ''), cwd: String(snap.cwd || ''),
        projectId: snap.projectId ?? null, live: snap.live === true,
        cols: Number(snap.cols) || 0, rows: Number(snap.rows) || 0,
        lastAt: Math.max(Number(snap.lastAgentAt) || 0, Number(snap.lastUserAt) || 0, tracked.lastAt || 0),
      });
      if (!tracked.live) { tracked.status = 'stopped'; tracked.prompt = null; tracked.draft = null; }
      else if (tracked.status === 'stopped') tracked.status = 'unknown';
      this.sessions.set(tracked.id, tracked);
      this.onChange('session', this.summary(tracked));
      // A session that just started reports its first status before it is listed.
      const early = this.early.get(tracked.id);
      if (early) {
        this.early.delete(tracked.id);
        if (tracked.live) for (const event of [early.status, early.menu]) if (event) this.event(event);
      }
    }
    for (const id of [...this.sessions.keys()]) if (!seen.has(id)) {
      this.sessions.delete(id);
      this.onChange('removed', { id });
    }
  }

  // One refresh at a time. A call during a refresh queues one more pass, so a
  // session created after a pass read the list is never missed. Resolves true
  // when the last pass read CliDeck's lists.
  sync() {
    if (this.syncing) { this.syncAgain = true; return this.syncing; }
    this.syncing = (async () => {
      let ok = false;
      try {
        do {
          this.syncAgain = false;
          try { await this.refresh(); ok = true; }
          catch (error) { ok = false; this.api.log?.(`phone refresh: ${error.message}`); }
        } while (this.syncAgain);
      } finally { this.syncing = null; }
      return ok;
    })();
    return this.syncing;
  }

  async seedLastMessages() {
    const list = [...this.sessions.values()].filter(row => !row.last).slice(0, 100);
    for (const tracked of list) {
      if (this.closed) return;
      try {
        const turns = await this.getTurns(tracked.id, 1);
        const turn = turns[turns.length - 1];
        if (turn && !tracked.last) { tracked.last = { role: turn.role, text: snippet(turn.text) }; this.onChange('session', this.summary(tracked)); }
      } catch {}
    }
  }

  projectName(tracked) {
    const project = this.projects.find(row => row && row.id === tracked.projectId);
    if (project?.name) return String(project.name);
    return tracked.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'No project';
  }

  approvalsAllowed(tracked) {
    if (tracked.provider === 'claude-code') return true;
    if (tracked.provider === 'opencode') return this.api.getSetting('opencode-approvals') === true;
    return false;
  }

  summary(tracked) {
    const request = [...this.requests].reverse().find(row => row.sessionId === tracked.id);
    return {
      id: tracked.id, name: tracked.name, provider: tracked.provider,
      agent: PROVIDER_NAMES[tracked.provider] || tracked.provider,
      project: { id: tracked.projectId, name: this.projectName(tracked) },
      live: tracked.live,
      status: tracked.prompt ? 'needs-you' : tracked.status,
      prompt: tracked.prompt && { id: tracked.prompt.id, context: tracked.prompt.context, choices: tracked.prompt.choices,
        answerable: this.approvalsAllowed(tracked) },
      last: tracked.last, lastAt: tracked.lastAt || 0,
      draft: tracked.draft,
      canPrompt: PROMPT_PROVIDERS.has(tracked.provider) && (tracked.live || RECEIPT_PROVIDERS.has(tracked.provider)),
      request: request ? this.requestSummary(request) : null,
    };
  }

  // The terminal size CliDeck last reported for a session, for the live terminal view.
  sizeOf(id) {
    const row = this.sessions.get(id);
    return row?.cols && row?.rows ? { cols: row.cols, rows: row.rows } : null;
  }

  isLive(id) { return this.sessions.get(id)?.live === true; }

  list() { return [...this.sessions.values()].map(row => this.summary(row)); }
  get(id) { const row = this.sessions.get(id); return row ? this.summary(row) : null; }

  async getTurns(id, count) {
    if (!this.sessions.has(id)) throw Error('Session no longer exists.');
    const bounded = this.api.capabilities?.boundedTurns === true;
    if (this.sessions.get(id).provider !== 'claude-code') {
      return bounded ? this.api.getTurns(id, count, 64000) : this.api.getTurns(id, count);
    }
    const limit = Math.max(1, Math.floor(Number(count) || 20));
    const wanted = limit + HIDDEN_TURN_ALLOWANCE;
    const raw = await (bounded ? this.api.getTurns(id, wanted, 64000) : this.api.getTurns(id, wanted));
    const turns = [];
    for (const [index, turn] of (Array.isArray(raw) ? raw : []).entries()) {
      if (turn?.role !== 'user') { turns.push(turn); continue; }
      const whole = index === 0 && bounded ? String(turn.text || '').replace(NOTICE_TAIL, '') : turn.text;
      const text = whole === turn.text ? hideNotices(turn.text) : (whole.trim() ? hideNotices(whole) : '');
      if (text) turns.push(text === turn.text ? turn : { ...turn, text });
    }
    return turns.slice(-limit);
  }

  // ---- new sessions -------------------------------------------------------

  // What the phone may start a session with: the agents above and CliDeck's projects.
  async createOptions() {
    const projects = await this.api.getProjects();
    this.projects = Array.isArray(projects) ? projects : [];
    return {
      agents: CREATE_PROVIDERS.map(id => ({ id, name: PROVIDER_NAMES[id] })),
      projects: this.projects.filter(row => row?.id && row.path).map(row => ({ id: String(row.id), name: String(row.name || row.path) })),
    };
  }

  // The terminal size of the most recently used desk-sized session, so a session
  // started from the phone is laid out for the desk, never for the phone.
  deskSize() {
    const rows = [...this.sessions.values()]
      .filter(row => row.live && row.cols >= MIN_DESK_COLS && row.rows >= 5)
      .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    return rows.length ? { cols: Math.min(rows[0].cols, 1000), rows: Math.min(rows[0].rows, 500) } : DESK_SIZE;
  }

  // A random "Adjective Animal" name that no listed session uses, as the desk gives.
  freeName() {
    const used = new Set([...this.sessions.values()].map(row => row.name).concat([...this.reserved]));
    const names = ADJECTIVES.flatMap(adjective => ANIMALS.map(animal => `${adjective} ${animal}`)).filter(name => !used.has(name));
    if (names.length) return names[Math.floor(this.random() * names.length) % names.length];
    for (let number = 2; ; number++) {
      const name = `${pick(ADJECTIVES, this.random)} ${pick(ANIMALS, this.random)} ${number}`;
      if (!used.has(name)) return name;
    }
  }

  // Types FIRST_PROMPT into a new Claude Code session once its input box shows,
  // unless it has become ready some other way. Gives up after FIRST_PROMPT_LIMIT_MS.
  sendFirstPrompt(id, deadline) {
    const log = error => this.api.log?.(`phone first prompt: ${error.message}`);
    // Over: past the deadline, stopped, or ready some other way. A session not
    // listed yet, or showing a question such as folder trust, is waited for.
    const over = () => {
      const tracked = this.sessions.get(id);
      return this.closed || this.now() >= deadline || (tracked && (!tracked.live || tracked.status === 'idle' || tracked.status === 'working'));
    };
    const waiting = () => !over() && Boolean(this.sessions.get(id)) && !this.sessions.get(id).prompt;
    if (over()) {
      if (!this.closed && this.now() >= deadline) this.api.log?.(`phone: ${id} did not show its input box in time; no first prompt sent`);
      return;
    }
    if (!waiting() || !readyForInput(this.screenLines(id))) {
      this.timers.setTimeout(() => this.sendFirstPrompt(id, deadline), FIRST_PROMPT_POLL_MS);
      return;
    }
    // Enter only if nothing changed and the box holds exactly the first prompt.
    // While the screen still shows part of it, the echo is on its way: wait a little.
    const submit = (tries) => {
      const line = waiting() ? promptLine(this.screenLines(id)) : null;
      if (line === FIRST_PROMPT) {
        const tracked = this.sessions.get(id);
        tracked.priming = true;
        this.api.writeInput(id, '\r').catch(error => { tracked.priming = false; log(error); });
      } else if (line !== null && tries > 1 && (readyForInput(this.screenLines(id)) || FIRST_PROMPT.startsWith(line))) {
        this.timers.setTimeout(() => submit(tries - 1), ENTER_DELAY_MS);
      } else this.api.log?.(`phone: ${id} changed before its first prompt was submitted; left as typed`);
    };
    this.api.writeInput(id, FIRST_PROMPT).then(() => this.timers.setTimeout(() => submit(10), ENTER_DELAY_MS)).catch(log);
  }

  // Starts a session in one of CliDeck's projects. The folder always comes from
  // CliDeck's project list, never from the phone.
  // allowed() is checked again just before the session starts, because the
  // phone's access can change while the project list is read.
  async create({ provider, projectId, name } = {}, { allowed = () => true } = {}) {
    if (typeof this.api.createSession !== 'function') throw Error('Starting sessions needs a newer CliDeck.');
    if (!CREATE_PROVIDERS.includes(provider)) throw Error('Choose an agent.');
    // Sizes are only as fresh as the last refresh (CliDeck does not report
    // resizes), and the refresh also rereads the projects.
    const fresh = await this.sync();
    const projects = await this.api.getProjects();
    this.projects = Array.isArray(projects) ? projects : [];
    const project = this.projects.find(row => row?.id && String(row.id) === String(projectId));
    if (!project?.path) throw Error('Choose a project.');
    const label = String(name ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (label.length > MAX_NAME) throw Error(`Names can be up to ${MAX_NAME} characters.`);
    const options = { provider, projectId: project.id, cwd: String(project.path), ...(fresh ? this.deskSize() : DESK_SIZE) };
    if (!allowed()) throw Object.assign(Error('Pairing is now required. Reload the page.'), { status: 401 });
    let snapshot;
    const chosen = label || this.freeName();
    // A generated name is held until the session is listed, so two starts at once differ.
    if (!label) this.reserved.add(chosen);
    try {
      try { snapshot = await this.api.createSession({ ...options, name: chosen }); }
      catch (error) {
        throw Error(label && /Could not create/.test(error.message)
          ? `Could not start the session. Is the name "${label}" already used in ${project.name || 'this project'}?`
          : error.message || 'Could not start the session.');
      }
      const id = snapshot?.sessionId || snapshot?.id;
      if (!id) throw Error('Could not start the session.');
      const deadline = this.now() + FIRST_PROMPT_LIMIT_MS;
      // The session exists now. If the list cannot be read, the next refresh shows it.
      await this.sync();
      if (provider === 'claude-code') this.sendFirstPrompt(String(id), deadline);
      return { id: String(id) };
    } finally { if (!label) this.reserved.delete(chosen); }
  }

  // ---- core events --------------------------------------------------------

  event(event) {
    if (this.closed || !event || typeof event !== 'object') return;
    const tracked = this.sessions.get(event.sessionId);
    if (event.type === 'session.reply') return this.replyEvent(event, tracked);
    if (!tracked) {
      if ((event.type === 'status' || event.type === 'menu') && typeof event.sessionId === 'string') {
        const early = this.early.get(event.sessionId) || {};
        early[event.type] = event;
        this.early.delete(event.sessionId);
        this.early.set(event.sessionId, early);
        if (this.early.size > MAX_EARLY) this.early.delete(this.early.keys().next().value);
      }
      return;
    }
    if (event.type === 'status') {
      if (event.state === 'working' || event.state === 'idle') tracked.status = event.state;
      if (event.state === 'working') { tracked.lastAt = this.now(); tracked.answeredKey = null; }
    } else if (event.type === 'menu') {
      const choices = Array.isArray(event.choices) ? event.choices
        .filter(choice => choice && /^\d{1,2}$/.test(String(choice.value)))
        .map(choice => ({ value: String(choice.value), label: snippet(choice.label, 200) })) : [];
      if (!choices.length) { tracked.prompt = null; tracked.answeredKey = null; }
      else {
        const context = String(event.context || '').slice(0, 2000);
        const key = JSON.stringify([context, choices]);
        // A report of the menu just answered, before the agent redraws, is not a new prompt.
        if (key === tracked.answeredKey) return;
        tracked.answeredKey = null;
        if (tracked.prompt?.key !== key) {
          tracked.prompt = { id: randomUUID(), key, context, choices, at: this.now() };
          this.onAttention('prompt', this.summary(tracked));
        }
      }
    } else if (event.type === 'turn.user') {
      // Only the reply to the phone's own first prompt goes without a notification.
      if (tracked.priming && String(event.text || '').trim() !== FIRST_PROMPT) tracked.priming = false;
      const text = tracked.provider === 'claude-code' ? hideNotices(event.text) : String(event.text || '');
      if (!text && tracked.provider === 'claude-code') return;
      tracked.last = { role: 'user', text: snippet(text) }; tracked.lastAt = Number(event.at) || this.now();
      this.onChange('turn', { sessionId: tracked.id, role: 'user', text });
    } else if (event.type === 'agent.final') {
      tracked.last = { role: 'agent', text: snippet(event.text) }; tracked.lastAt = Number(event.at) || this.now();
      tracked.draft = null;
      this.onChange('turn', { sessionId: tracked.id, role: 'agent', text: String(event.text || '') });
      // The reply to the phone's own first prompt is not worth a notification.
      if (tracked.priming) tracked.priming = false;
      else this.onAttention('reply', this.summary(tracked));
    } else return;
    this.onChange('session', this.summary(tracked));
  }

  replyEvent(event, tracked) {
    if (event.origin !== `plugin:${this.api.id}`) return;
    const row = this.requests.find(value => value.id === event.requestId && value.sessionId === event.sessionId);
    // CliDeck sends turn.ended after every agent.final, with a "no text reply"
    // reason; once the reply is in, later events for the request change nothing.
    if (!row || row.state === 'done') return;
    const phase = event.phase;
    if (phase === 'turn.started') this.setRequest(row, { state: 'working', message: '' });
    else if (phase === 'agent.update' && tracked && !SCREEN_DRAFT_PROVIDERS.has(tracked.provider)) {
      tracked.draft = { requestId: row.id, text: String(event.text || '').slice(-8000) };
      this.onChange('draft', { sessionId: tracked.id, requestId: row.id, text: tracked.draft.text });
    } else if (phase === 'agent.final' || phase === 'turn.ended' || phase === 'request.acknowledged') {
      if (tracked) tracked.draft = null;
      const message = phase === 'turn.ended' ? String(event.reason || 'The turn ended without a reply.')
        : phase === 'request.acknowledged' ? 'Cleared at the desk. It was not resent.' : '';
      this.setRequest(row, { state: 'done', message });
      this.api.releaseRequest(row.id).catch(() => {});
      if (tracked) this.onChange('session', this.summary(tracked));
    }
  }

  // ---- approval prompts ---------------------------------------------------

  // Closes a session as the desk does: the agent ends and CliDeck removes the
  // session and its chat. The name must match, so a stale page cannot close a
  // session it does not show.
  async closeSession(sessionId, name) {
    if (typeof this.api.closeSession !== 'function') throw Error('Closing sessions needs a newer CliDeck.');
    // Compare with CliDeck's list as it is now, not as last seen: a rename at the desk counts.
    if (!(await this.sync())) throw Error('Could not read CliDeck\'s sessions. Try again.');
    const tracked = this.sessions.get(sessionId);
    if (!tracked) throw Error('Session no longer exists.');
    if (typeof name !== 'string' || name !== tracked.name) throw Error('The session changed. Reload and try again.');
    if (!(await this.api.closeSession(sessionId))) throw Error('CliDeck did not close the session.');
    await this.sync();
    return { ok: true };
  }

  // Presses a key in a running session's terminal, as if typed at the desk.
  // Esc cancels a question the phone cannot answer, or interrupts a working
  // agent: unless confirmed, it is refused while the session works or its
  // status is not known. An approval meant for the desk is left alone.
  async pressKey(sessionId, key, { confirmed = false } = {}) {
    if (typeof key !== 'string' || !Object.hasOwn(KEYS, key)) throw Error('That key is not available.');
    const tracked = this.sessions.get(sessionId);
    if (!tracked?.live) throw Error('The session is not running.');
    if (tracked.prompt && !this.approvalsAllowed(tracked)) throw Error('Answer this prompt at the desk.');
    if (!confirmed && !tracked.prompt && tracked.status !== 'idle') {
      return { ok: false, confirm: `${tracked.name} may be working. Press Esc anyway? It interrupts the agent, unless the agent is waiting on a question.` };
    }
    await this.api.writeInput(sessionId, KEYS[key]);
    return { ok: true };
  }

  // Types the chosen number only if the same prompt is still showing.
  async choose(sessionId, promptId, value) {
    const tracked = this.sessions.get(sessionId);
    if (!tracked) return { ok: false, code: 'gone', message: 'Session no longer exists.' };
    const prompt = tracked.prompt;
    if (!prompt || prompt.id !== promptId) {
      return { ok: false, code: 'changed', message: prompt ? 'The prompt changed. Check the new one.' : 'That prompt is no longer showing. It may have been answered at the desk.', session: this.summary(tracked) };
    }
    if (!this.approvalsAllowed(tracked)) return { ok: false, code: 'desk', message: 'Answer this prompt at the desk.' };
    const choice = prompt.choices.find(row => row.value === String(value));
    if (!choice) return { ok: false, code: 'invalid', message: 'That choice is not on the prompt.' };
    if (!tracked.live) return { ok: false, code: 'gone', message: 'The session is not running.' };
    // Clear first so a second tap, or a duplicate request, cannot type again.
    tracked.prompt = null;
    tracked.answeredKey = prompt.key;
    this.onChange('session', this.summary(tracked));
    try {
      await this.api.writeInput(sessionId, choice.value);
    } catch (error) {
      if (!tracked.prompt && tracked.answeredKey === prompt.key) {
        tracked.prompt = prompt; tracked.answeredKey = null;
        this.onChange('session', this.summary(tracked));
      }
      return { ok: false, code: 'failed', message: `Could not type the answer: ${error.message}` };
    }
    return { ok: true, message: `Answered: ${choice.label}` };
  }

  // ---- prompts from the phone ---------------------------------------------

  requestSummary(row) {
    return { id: row.id, sessionId: row.sessionId, text: snippet(row.text, 200), state: row.state, message: row.message, at: row.at,
      clearable: row.state === 'uncertain' && row.mode === 'prompt' };
  }

  setRequest(row, patch) {
    Object.assign(row, patch);
    const seen = this.seenIds.find(value => value.id === row.id);
    if (seen && (row.state === 'failed' || row.state === 'done')) { seen.state = row.state; seen.message = String(row.message || '').slice(0, 300); }
    this.save();
    this.onChange('request', this.requestSummary(row));
    const tracked = this.sessions.get(row.sessionId);
    if (tracked) this.onChange('session', this.summary(tracked));
  }

  save() {
    // Keep active requests and the newest finished ones.
    const active = this.requests.filter(row => row.state !== 'done' && row.state !== 'failed');
    const finished = this.requests.filter(row => row.state === 'done' || row.state === 'failed').slice(-50);
    this.store.value.requests = this.requests.filter(row => active.includes(row) || finished.includes(row));
    this.store.save();
  }

  // Accepts a prompt from the phone. The same requestId always maps to the same
  // request, so a phone retry never sends twice.
  submit(sessionId, requestId, rawText) {
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{8,100}$/.test(requestId)) throw Error('Invalid request ID.');
    if (typeof rawText !== 'string') throw Error('Write a message.');
    const text = cleanPrompt(rawText);
    if (!text.trim() || text.length > MAX_TEXT) throw Error(`Write 1 to ${MAX_TEXT} characters.`);
    const fingerprint = createHash('sha256').update(`${sessionId}\n${text}`).digest('hex');
    const existing = this.requests.find(row => row.id === requestId);
    if (existing) {
      if (existing.sessionId !== sessionId || existing.text !== text) throw Error('Request ID already used for a different prompt.');
      return this.requestSummary(existing);
    }
    // Finished requests are pruned, but their IDs are remembered so a late retry never sends twice.
    const seen = this.seenIds.find(row => row.id === requestId);
    if (seen) {
      if (seen.fingerprint !== fingerprint) throw Error('Request ID already used for a different prompt.');
      const failed = seen.state === 'failed';
      return { id: requestId, sessionId, text: snippet(text, 200), state: failed ? 'failed' : 'done',
        message: failed ? seen.message || 'It was not sent.' : 'Already sent earlier. It was not sent again.', at: seen.at, clearable: false };
    }
    const tracked = this.sessions.get(sessionId);
    if (!tracked) throw Error('Session no longer exists.');
    if (!PROMPT_PROVIDERS.has(tracked.provider)) throw Error('This session does not accept prompts from the phone.');
    if (!tracked.live && !RECEIPT_PROVIDERS.has(tracked.provider)) throw Error('Start this session at the desk first.');
    if (this.requests.some(row => row.sessionId === sessionId && ['queued', 'sending', 'uncertain'].includes(row.state))) {
      throw Error('A phone prompt for this session is still waiting. Wait for it, or clear it at the desk.');
    }
    if (this.requests.length >= MAX_REQUESTS) throw Error('Too many phone prompts are stored.');
    this.store.value.seenIds = [...this.seenIds, { id: requestId, fingerprint, at: this.now() }].slice(-MAX_SEEN_IDS);
    const row = { id: requestId, sessionId, text, mode: RECEIPT_PROVIDERS.has(tracked.provider) ? 'receipt' : 'prompt',
      state: 'queued', message: '', at: this.now(), nextAt: this.now() };
    this.requests.push(row);
    this.setRequest(row, {});
    this.schedule(0);
    return this.requestSummary(row);
  }

  schedule(delay) {
    if (this.closed) return;
    this.timers.clearTimeout(this.timer);
    const due = this.requests.filter(row => row.state === 'queued').map(row => row.nextAt);
    if (!due.length) { this.timer = null; return; }
    this.timer = this.timers.setTimeout(() => { this.timer = null; this.work().catch(error => this.api.log(`phone: ${error.message}`)); },
      Math.max(delay, Math.min(...due) - this.now(), 0));
    this.timer?.unref?.();
  }

  async work() {
    if (this.working || this.closed) return;
    this.working = true;
    try {
      for (const row of this.requests.filter(value => value.state === 'queued' && value.nextAt <= this.now())) {
        if (this.closed) return;
        await this.deliver(row);
      }
    } finally {
      this.working = false;
      this.schedule(0);
    }
  }

  async deliver(row) {
    if (this.now() - row.at > QUEUE_LIMIT_MS) {
      this.setRequest(row, { state: 'failed', message: 'The session stayed busy for 10 minutes. The prompt was not sent.' });
      if (row.mode === 'receipt') this.api.releaseRequest(row.id).catch(() => {});
      return;
    }
    if (row.mode === 'receipt') {
      let result;
      try { result = await this.api.submitRequest(row.sessionId, row.id, row.text, { resume: true }); }
      catch (error) { result = { state: 'error', message: error.message }; }
      // The reply may have started or finished while submitRequest was running.
      if (row.state !== 'queued' || !this.requests.includes(row)) return;
      if (result.state === 'waiting') this.setRequest(row, { state: 'queued', message: `Queued: ${result.message || 'the agent is busy.'}`, nextAt: this.now() + RETRY_MS });
      else if (result.state === 'sent') this.setRequest(row, { state: 'sent', message: '' });
      else if (result.state === 'uncertain') this.setRequest(row, { state: 'uncertain', message: 'Could not confirm it was sent. Check the session at the desk; it will not be resent.' });
      else this.setRequest(row, { state: 'failed', message: result.message || 'The prompt was not sent.' });
      return;
    }
    // sendPrompt: only safe to retry while CliDeck reports nothing was submitted.
    this.setRequest(row, { state: 'sending' });
    try {
      await this.api.sendPrompt(row.sessionId, row.text);
      this.setRequest(row, { state: 'done', message: 'Sent. The reply will appear when the agent finishes.' });
    } catch (error) {
      const message = String(error?.message || error);
      if (notSubmitted(message)) {
        const busy = /busy|typing/.test(message);
        if (busy) this.setRequest(row, { state: 'queued', message: 'Queued: the agent is busy.', nextAt: this.now() + RETRY_MS });
        else this.setRequest(row, { state: 'failed', message });
      } else {
        this.setRequest(row, { state: 'uncertain', message: 'Could not confirm it was sent. Check the session at the desk; it will not be resent.' });
      }
    }
  }

  // Clears an unconfirmed sendPrompt delivery after the user has checked the chat.
  // Unconfirmed receipt deliveries are held by CliDeck and are cleared at the desk.
  clear(requestId) {
    const row = this.requests.find(value => value.id === requestId);
    if (!row || row.state !== 'uncertain') throw Error('There is no unconfirmed prompt with that ID.');
    if (row.mode === 'receipt') throw Error('Clear this one at the desk, in the session\'s error notice.');
    this.setRequest(row, { state: 'done', message: 'Cleared. It was not resent.' });
    return this.requestSummary(row);
  }

  // After a plugin restart, match stored requests with CliDeck's receipts.
  async recoverRequests() {
    let receipts = [], known = true;
    try { receipts = await this.api.getRequests(); } catch { known = false; }
    const release = [];
    for (const row of this.requests) {
      const receipt = receipts.find(value => value.id === row.id);
      if (row.state === 'sending') {
        row.state = 'uncertain'; row.message = 'The plugin restarted while sending. Check the session at the desk; it will not be resent.';
      } else if (!known) {
        // CliDeck's ledger could not be read: decide nothing that depends on it.
        continue;
      } else if (row.mode === 'receipt' && row.state !== 'done' && row.state !== 'failed') {
        if (receipt?.state === 'uncertain') { row.state = 'uncertain'; row.message = receipt.message; }
        else if (receipt?.state === 'complete') {
          const refused = receipt.resultState === 'error';
          row.state = refused ? 'failed' : 'done';
          row.message = refused ? receipt.message || 'The prompt was not sent.' : receipt.answer ? '' : receipt.message || '';
          release.push(row.id);
        } else if (receipt && ['sent', 'working'].includes(receipt.state)) {
          // Delivered and still running: the reply events will finish it.
          row.state = receipt.state;
        } else if (receipt && ['pending', 'delivering'].includes(receipt.state)) {
          // Not delivered yet, or being delivered now. Retrying with the same ID is safe.
          row.state = 'queued'; row.nextAt = this.now();
        } else if (receipt) {
          row.state = 'uncertain'; row.message = 'CliDeck reports an unexpected state for this prompt. Check the session at the desk.';
        } else if (row.state === 'uncertain') { row.state = 'done'; row.message = 'Cleared at the desk. It was not resent.'; }
        else if (row.state !== 'queued') { row.state = 'done'; row.message = 'The plugin restarted before the reply was captured. Check the session; it was not resent.'; }
      }
    }
    for (const receipt of receipts) {
      if (!this.requests.some(row => row.id === receipt.id) && receipt.state !== 'uncertain') release.push(receipt.id);
    }
    // Save first: a released receipt is gone from CliDeck, so the stored state must already reflect it.
    this.save();
    for (const id of release) this.api.releaseRequest(id).catch(() => {});
  }
}

module.exports = { readyForInput, Hub, RECEIPT_PROVIDERS, PROMPT_PROVIDERS, snippet, hideNotices };
