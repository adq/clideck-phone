const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { join } = require('node:path');
const { activate } = require('../phone/server');
const { fakeApi } = require('./helpers');

// The status command asks the tailscale program for this machine's name. With
// an empty PATH it is not found, so the tests never depend on this computer.
process.env.PATH = fs.mkdtempSync(join(os.tmpdir(), 'phone-empty-path-'));
test.after(() => fs.rmSync(process.env.PATH, { recursive: true, force: true }));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

// The whole plugin API, as CliDeck gives it to activate().
async function plugin({ settings = {}, refuse = [], api: extra = {} } = {}) {
  const port = await freePort();
  const handlers = new Map(); const commands = new Map(); const messages = new Map();
  const settingsListeners = []; const shutdown = []; const logs = [];
  const api = fakeApi({ settings: { port, access: 'open', ...settings } });
  api.sessions[0].pid = 100; api.sessions[0].cols = 40; api.sessions[0].rows = 10;
  Object.assign(api, {
    dir: join(__dirname, '..', 'phone'),
    dataDir: fs.mkdtempSync(join(os.tmpdir(), 'phone-server-test-')),
    log: message => logs.push(message),
    onEvent(types, handler) {
      for (const type of [].concat(types)) {
        if (refuse.includes(type)) throw new TypeError('onEvent requires canonical CliDeck event names and a handler.');
        if (!handlers.has(type)) handlers.set(type, []);
        handlers.get(type).push(handler);
      }
    },
    registerCommand(name, handler) { commands.set(name, handler); },
    onClientMessage(name, handler) { messages.set(name, handler); },
    onSettingsChange(handler) { settingsListeners.push(handler); },
    onShutdown(handler) { shutdown.push(handler); },
    async getSession(id) { const row = api.sessions.find(value => value.sessionId === id); return row ? { ...row } : null; },
    ...extra,
  });
  try { await activate(api); }
  catch (error) { fs.rmSync(api.dataDir, { recursive: true, force: true }); throw error; }
  const emit = async (type, event) => {
    for (const handler of handlers.get(type) || []) handler({ type, ...event });
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  };
  const close = async () => {
    for (const handler of shutdown) await handler();
    fs.rmSync(api.dataDir, { recursive: true, force: true });
  };
  const run = async (name, ...args) => {
    const result = await commands.get(name)({ args });
    return { ...result, value: result.stdout ? JSON.parse(result.stdout) : null };
  };
  return { api, port, base: `http://127.0.0.1:${port}`, emit, close, run, logs, messages, settingsListeners };
}

async function readStream(response) {
  const reader = response.body.getReader();
  let text = '';
  return {
    async until(pattern) {
      while (!pattern.test(text)) {
        const { value, done } = await reader.read();
        if (done) return false;
        text += new TextDecoder().decode(value);
      }
      return true;
    },
    get text() { return text; },
    cancel: () => reader.cancel(),
  };
}

test('output from CliDeck reaches the terminal stream, and a stopped session ends it', { timeout: 5000 }, async t => {
  const ctx = await plugin(); t.after(ctx.close);
  await ctx.emit('output', { sessionId: 's-claude', data: 'hello from the agent\r\n' });
  const response = await fetch(`${ctx.base}/api/sessions/s-claude/screen`);
  assert.equal(response.status, 200);
  const stream = await readStream(response);
  assert.ok(await stream.until(/hello from the agent/));
  assert.match(stream.text, /"cols":40/, 'the screen uses the size CliDeck reported');

  ctx.api.sessions[0].live = false;
  await ctx.emit('session.closed', { sessionId: 's-claude' });
  assert.ok(await stream.until(/"ended":true/));
  assert.equal(await stream.until(/never/), false, 'the stream closes');
});

test('a restart with a new process ID clears the screen', { timeout: 5000 }, async t => {
  const ctx = await plugin(); t.after(ctx.close);
  await ctx.emit('output', { sessionId: 's-claude', data: 'before restart' });
  const response = await fetch(`${ctx.base}/api/sessions/s-claude/screen`);
  const stream = await readStream(response);
  t.after(() => stream.cancel());
  assert.ok(await stream.until(/before restart/));
  await ctx.emit('session.created', { sessionId: 's-claude', pid: 200, cols: 40, rows: 10 });
  await ctx.emit('output', { sessionId: 's-claude', data: 'after restart' });
  assert.ok(await stream.until(/"lines":\["after restart"\]/));
});

test('output from a session started during a refresh is kept', { timeout: 5000 }, async t => {
  const ctx = await plugin(); t.after(ctx.close);
  let release;
  const getSessions = ctx.api.getSessions;
  // The list is taken when the refresh asks for it, but handed back later.
  ctx.api.getSessions = () => { const list = getSessions(); return new Promise(resolve => { release = () => resolve(list); }); };
  const added = { sessionId: 's-new', provider: 'claude-code', name: 'New', cwd: '/tmp', live: true, projectId: null, pid: 5, cols: 40, rows: 10 };
  await ctx.emit('config', {});
  // The first refresh's list is taken before the new session exists.
  const first = release; ctx.api.sessions.push(added);
  await ctx.emit('session.created', { sessionId: 's-new', pid: 5, cols: 40, rows: 10 });
  await ctx.emit('output', { sessionId: 's-new', data: 'first draw' });
  ctx.api.getSessions = getSessions;
  first();
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  const response = await fetch(`${ctx.base}/api/sessions/s-new/screen`);
  const stream = await readStream(response);
  t.after(() => stream.cancel());
  assert.ok(await stream.until(/first draw/));
});

test('a CliDeck without the output event still runs, with the terminal view off', async t => {
  const ctx = await plugin({ refuse: ['output'] }); t.after(ctx.close);
  assert.ok(ctx.logs.some(line => /live terminal is off/.test(line)));
  const response = await fetch(`${ctx.base}/api/sessions/s-claude/screen`);
  assert.equal(response.status, 404);
  const sessions = await (await fetch(`${ctx.base}/api/sessions`)).json();
  assert.equal(sessions.sessions.length, 3, 'the rest of the page works');
});

test('a CliDeck missing a required API refuses to start the plugin', async () => {
  const api = fakeApi({ api: { writeInput: undefined } });
  await assert.rejects(activate(api), /newer CliDeck plugin API \(missing writeInput\)/);
});

test('status, pairing and device commands', { timeout: 5000 }, async t => {
  const ctx = await plugin({ settings: { access: 'paired' } }); t.after(ctx.close);
  const status = await ctx.run('status');
  assert.equal(status.exitCode, 0);
  assert.equal(status.value.port, ctx.port);
  assert.equal(status.value.pairing, true);
  assert.equal((await ctx.run('status', 'extra')).exitCode, 1);

  const pair = await ctx.run('pair');
  assert.match(pair.value.code, /^[A-Z0-9]+$/);
  assert.equal((await ctx.run('pair', 'extra')).exitCode, 1);

  const paired = await fetch(`${ctx.base}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ctx.base },
    body: JSON.stringify({ code: pair.value.code, name: 'Test phone' }) });
  assert.equal(paired.status, 200);
  const cookie = paired.headers.get('set-cookie').split(';')[0];
  const subscribed = await fetch(`${ctx.base}/api/push/subscribe`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ctx.base, Cookie: cookie },
    body: JSON.stringify({ subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/x' } }) });
  assert.equal(subscribed.status, 200);
  const events = await readStream(await fetch(`${ctx.base}/events`, { headers: { Cookie: cookie } }));
  assert.ok(await events.until(/event: snapshot/));
  const devices = await ctx.run('devices');
  assert.equal(devices.value.devices.length, 1);
  assert.equal((await ctx.run('devices', 'revoke', 'nope')).exitCode, 1);
  assert.equal((await ctx.run('devices', 'bad')).exitCode, 1);
  const revoked = await ctx.run('devices', 'revoke', devices.value.devices[0].id);
  assert.deepEqual(revoked.value.devices, []);
  assert.equal(await events.until(/never/), false, 'the revoked phone\'s stream is closed');
  const saved = JSON.parse(fs.readFileSync(join(ctx.api.dataDir, 'phone.json'), 'utf8'));
  assert.deepEqual(saved.subscriptions, [], 'its push subscription is dropped');
});

test('pairing is refused while access is open', async t => {
  const ctx = await plugin(); t.after(ctx.close);
  const pair = await ctx.run('pair');
  assert.equal(pair.exitCode, 1);
  assert.match(pair.stderr, /Pairing is off/);
  const replies = [];
  await ctx.messages.get('pair')({}, { reply: (name, data) => replies.push([name, data]) });
  assert.equal(replies[0][1].ok, false);
});

test('the desktop Pair button gets a code when pairing is on', async t => {
  const ctx = await plugin({ settings: { access: 'paired' } }); t.after(ctx.close);
  const replies = [];
  await ctx.messages.get('pair')({}, { reply: (name, data) => replies.push([name, data]) });
  assert.equal(replies[0][0], 'paired');
  assert.equal(replies[0][1].ok, true);
  assert.match(replies[0][1].code, /^[A-Z0-9]+$/);
});

test('a port that is taken is reported, and choosing another one starts the page', async t => {
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const taken = blocker.address().port;
  const ctx = await plugin({ settings: { port: taken } }); t.after(ctx.close);
  const status = await ctx.run('status');
  assert.equal(status.exitCode, 1);
  assert.match(status.value.next, /Cannot listen on 127\.0\.0\.1:\d+/);

  ctx.api.settings.port = await freePort();
  for (const listener of ctx.settingsListeners) listener();
  let after;
  for (const deadline = Date.now() + 3000; Date.now() < deadline;) {
    after = await ctx.run('status');
    if (after.exitCode === 0) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(after.exitCode, 0);
  assert.equal(after.value.port, ctx.api.settings.port);
});
