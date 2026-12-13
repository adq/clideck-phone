const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { JsonStore } = require('../phone/lib/store');

// Every temporary folder is removed when the test process ends.
const made = [];
process.on('exit', () => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

function tempStore(seed = {}) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'phone-test-'));
  made.push(dir);
  const store = new JsonStore(dir, 'phone.json', () => ({ version: 1, devices: [], subscriptions: [], requests: [], ...seed }));
  return { dir, store };
}

// A stand-in for CliDeck's plugin API that records what the plugin asks for.
function fakeApi(overrides = {}) {
  const calls = [];
  const settings = { 'opencode-approvals': false, ...overrides.settings };
  const api = {
    id: 'phone', capabilities: { boundedTurns: true },
    sessions: [
      { sessionId: 's-claude', provider: 'claude-code', name: 'Claude one', cwd: '/home/u/app', live: true, projectId: 'p1' },
      { sessionId: 's-open', provider: 'opencode', name: 'Open one', cwd: '/home/u/site', live: true, projectId: null },
      { sessionId: 's-dorm', provider: 'claude-code', name: 'Sleeping', cwd: '/home/u/app', live: false, projectId: 'p1' },
    ],
    projects: [{ id: 'p1', name: 'App', path: '/home/u/app' }],
    turns: { 's-claude': [{ role: 'user', text: 'hi' }, { role: 'agent', text: 'hello there' }] },
    receipts: [],
    submitResults: [],
    sendPromptResults: [],
    log() {},
    getSetting: key => settings[key],
    settings,
    async getSessions() { return api.sessions.map(row => ({ ...row })); },
    async getProjects() { return api.projects; },
    async getTurns(id, count, max) { calls.push(['getTurns', id, count, max]); return (api.turns[id] || []).slice(-count); },
    async submitRequest(...args) { calls.push(['submitRequest', ...args]); return api.submitResults.shift() || { state: 'sent', message: '' }; },
    async sendPrompt(...args) {
      calls.push(['sendPrompt', ...args]);
      const next = api.sendPromptResults.shift();
      if (next instanceof Error) throw next;
      return true;
    },
    async getRequests() { return api.receipts; },
    async releaseRequest(id) { calls.push(['releaseRequest', id]); return true; },
    createResults: [],
    async createSession(options) {
      calls.push(['createSession', options]);
      const next = api.createResults.shift();
      if (next instanceof Error) throw next;
      const sessionId = `s-new-${calls.length}`;
      api.sessions.push({ sessionId, provider: options.provider, name: options.name || 'New', cwd: options.cwd, live: true,
        projectId: options.projectId, cols: options.cols, rows: options.rows });
      return { sessionId };
    },
    async closeSession(id) {
      calls.push(['closeSession', id]);
      const before = api.sessions.length;
      api.sessions = api.sessions.filter(row => row.sessionId !== id);
      return api.sessions.length < before;
    },
    async writeInput(...args) { calls.push(['writeInput', ...args]); return true; },
    calls,
    ...overrides.api,
  };
  return api;
}

// Timers that only run when the test says so.
function manualTimers() {
  let next = 1; const pending = new Map();
  return {
    setTimeout(fn) { const id = next++; pending.set(id, fn); return id; },
    clearTimeout(id) { pending.delete(id); },
    async flush() {
      for (let round = 0; round < 10 && pending.size; round++) {
        const fns = [...pending.values()]; pending.clear();
        for (const fn of fns) fn();
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
      }
    },
    get size() { return pending.size; },
  };
}

module.exports = { tempStore, fakeApi, manualTimers };
