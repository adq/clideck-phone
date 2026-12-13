const test = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { Hub } = require('../phone/lib/hub');
const { Auth } = require('../phone/lib/auth');
const { Push } = require('../phone/lib/push');
const http = require('node:http');
const { PhoneServer, allowedHost } = require('../phone/lib/http');
const { tempStore, fakeApi, manualTimers } = require('./helpers');

async function serve({ requirePairing, allowedHosts, screens } = {}) {
  const api = fakeApi();
  const { store } = tempStore();
  const auth = new Auth(store);
  const push = new Push(store, { send: async () => 201 });
  let server;
  const hub = new Hub(api, { store, timers: manualTimers(), onChange: (kind, data) => server?.broadcast(kind, data) });
  await hub.start();
  server = new PhoneServer({ dir: join(__dirname, '..', 'phone'), hub, auth, push, screens, requirePairing, allowedHosts });
  const port = await server.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const origin = { Origin: base, 'Content-Type': 'application/json' };
  const post = (path, body, headers = origin) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { api, hub, auth, push, server, base, origin, post };
}

async function paired(ctx) {
  const { code } = ctx.auth.createCode();
  const response = await ctx.post('/api/pair', { code, name: 'Test phone' });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  return { cookie, headers: { ...ctx.origin, Cookie: cookie } };
}

test('static files are served with a strict content security policy', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const page = await fetch(`${ctx.base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await page.text(), /<title>CliDeck<\/title>/);
  assert.equal((await fetch(`${ctx.base}/sw.js`)).headers.get('service-worker-allowed'), '/');
  assert.equal((await fetch(`${ctx.base}/../server.js`)).status, 404);
  assert.equal((await fetch(`${ctx.base}/lib/auth.js`)).status, 404);
});

test('API needs a paired cookie; pairing sets it', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const denied = await fetch(`${ctx.base}/api/sessions`);
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).pair, true);
  const { cookie } = await paired(ctx);
  const ok = await fetch(`${ctx.base}/api/sessions`, { headers: { Cookie: cookie } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).sessions.length, 3);
});

test('cross-site posts are refused', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { cookie } = await paired(ctx);
  const evil = await ctx.post('/api/sessions/s-claude/prompt', { requestId: 'req-evil0001', text: 'rm -rf' },
    { Origin: 'https://evil.example', 'Content-Type': 'application/json', Cookie: cookie });
  assert.equal(evil.status, 403);
  const form = await fetch(`${ctx.base}/api/sessions/s-claude/prompt`, { method: 'POST', headers: { Origin: ctx.base, Cookie: cookie, 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(form.status, 415);
  assert.equal(ctx.api.calls.some(([name]) => name === 'submitRequest'), false);
});

test('turns, prompt and choose work end to end', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { headers, cookie } = await paired(ctx);
  const turns = await (await fetch(`${ctx.base}/api/sessions/s-claude/turns?count=5`, { headers: { Cookie: cookie } })).json();
  assert.equal(turns.turns.length, 2);
  // Claude sessions read 6 extra turns to make up for hidden task notifications.
  assert.deepEqual(ctx.api.calls.findLast(([name]) => name === 'getTurns').slice(2), [11, 64000]);

  const sent = await ctx.post('/api/sessions/s-claude/prompt', { requestId: 'req-http0001', text: 'status?' }, headers);
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).request.state, 'queued');

  ctx.hub.event({ type: 'menu', sessionId: 's-claude', context: 'Allow?', choices: [{ value: '1', label: 'Yes' }, { value: '2', label: 'No' }] });
  const promptId = ctx.hub.get('s-claude').prompt.id;
  const stale = await ctx.post('/api/sessions/s-claude/choose', { promptId: 'not-it', value: '1' }, headers);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'changed');
  const chosen = await ctx.post('/api/sessions/s-claude/choose', { promptId, value: '1' }, headers);
  assert.equal(chosen.status, 200);
  assert.deepEqual(ctx.api.calls.filter(([name]) => name === 'writeInput'), [['writeInput', 's-claude', '1']]);
});

test('event stream sends a snapshot, then live changes', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { cookie } = await paired(ctx);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${ctx.base}/events`, { headers: { Cookie: cookie }, signal: controller.signal });
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = response.body.getReader();
  let text = '';
  const until = async pattern => {
    while (!pattern.test(text)) text += new TextDecoder().decode((await reader.read()).value);
  };
  await until(/event: snapshot/);
  assert.equal(ctx.server.viewers, 1);
  ctx.hub.event({ type: 'status', sessionId: 's-claude', state: 'working' });
  await until(/event: session\ndata: .*"status":"working"/);
});

test('a refused push subscription is a 400 with its reason', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { headers } = await paired(ctx);
  const refused = await ctx.post('/api/push/subscribe', { subscription: { endpoint: 'https://evil.example/push' } }, headers);
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /unsupported push service evil\.example/);
  const allowed = await ctx.post('/api/push/subscribe', { subscription: { endpoint: 'https://jmt17.google.com/fcm/send/x' } }, headers);
  assert.equal(allowed.status, 200);
  assert.equal(ctx.push.subscriptions.length, 1);
  const empty = await fetch(ctx.base + '/api/push/subscribe', { method: 'POST', headers, body: 'null' });
  assert.equal(empty.status, 400);
  assert.match((await empty.json()).error, /no endpoint/);
});

test('a failed save while subscribing is a logged 500 without details', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { headers } = await paired(ctx);
  const logs = [];
  ctx.server.log = line => logs.push(line);
  ctx.push.store.save = () => { throw Error('disk full at /secret/path'); };
  const failed = await ctx.post('/api/push/subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/x' } }, headers);
  assert.equal(failed.status, 500);
  assert.equal((await failed.json()).error, 'Internal error.');
  assert.match(logs.join('\n'), /disk full/);
});

test('with pairing off, any same-origin browser gets in without a cookie', async t => {
  let pairing = false;
  const ctx = await serve({ requirePairing: () => pairing }); t.after(() => ctx.server.close());
  const me = await fetch(`${ctx.base}/api/me`);
  assert.equal(me.status, 200);
  const body = await me.json();
  assert.equal(body.pairing, false);
  assert.equal(body.device.id, 'open');
  assert.equal((await fetch(`${ctx.base}/api/sessions`)).status, 200);
  assert.equal((await ctx.post('/api/pair', { code: 'ABCDEFGH' })).status, 409);
  assert.equal((await ctx.post('/api/logout', {})).status, 409);
  const crossSite = await ctx.post('/api/push/subscribe', {}, { Origin: 'http://evil.example', 'Content-Type': 'application/json' });
  assert.equal(crossSite.status, 403);
  pairing = true;
  assert.equal((await fetch(`${ctx.base}/api/me`)).status, 401);
});

// fetch() cannot set Host, so raw requests test host names.
function raw(base, { method = 'GET', path = '/', headers = {}, body, beforeEnd } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(base + path, { method, headers }, response => {
      let text = ''; response.on('data', chunk => { text += chunk; }); response.on('end', () => resolve({ status: response.statusCode, text }));
    });
    request.on('error', reject);
    if (body === undefined) { request.end(); return; }
    const half = Math.floor(body.length / 2);
    request.write(body.slice(0, half));
    setTimeout(() => { beforeEnd?.(); request.end(body.slice(half)); }, 50);
  });
}

test('host names: IPv4, localhost and configured names only', () => {
  const req = host => ({ headers: { host } });
  assert.ok(allowedHost(req('192.168.1.20:7843'), []));
  assert.ok(allowedHost(req('localhost:7843'), []));
  assert.ok(allowedHost(req('MyBox:7843'), ['mybox']));
  assert.ok(allowedHost(req('mybox.:7843'), ['mybox']));
  assert.ok(!allowedHost(req('[fe80::1]:7843'), []));
  assert.ok(!allowedHost(req('evil.example:7843'), ['mybox']));
  assert.ok(!allowedHost(req(''), []));
});

test('open mode refuses unknown host names, even with a matching Origin', async t => {
  const ctx = await serve({ requirePairing: () => false, allowedHosts: () => ['mybox'] }); t.after(() => ctx.server.close());
  const rebound = await raw(ctx.base, { path: '/api/sessions', headers: { Host: 'evil.example:7843' } });
  assert.equal(rebound.status, 403);
  const page = await raw(ctx.base, { path: '/', headers: { Host: 'evil.example:7843' } });
  assert.equal(page.status, 403);
  const named = await raw(ctx.base, { path: '/api/sessions', headers: { Host: 'mybox:7843' } });
  assert.equal(named.status, 200);
});

test('a request started in open mode is refused if pairing is turned on before its body ends', async t => {
  let pairing = false;
  const ctx = await serve({ requirePairing: () => pairing }); t.after(() => ctx.server.close());
  const host = new URL(ctx.base).host;
  const sessionId = ctx.api.sessions[0].sessionId;
  const body = JSON.stringify({ requestId: 'r-mid-switch', text: 'hello' });
  const response = await raw(ctx.base, {
    method: 'POST', path: `/api/sessions/${sessionId}/prompt`, body,
    headers: { Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    beforeEnd: () => { pairing = true; },
  });
  assert.equal(response.status, 401);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!ctx.api.calls.some(call => call.includes('r-mid-switch')));

  // Switched to paired and straight back to open while the body was arriving: still refused.
  pairing = false;
  const flipped = await raw(ctx.base, {
    method: 'POST', path: `/api/sessions/${sessionId}/prompt`, body,
    headers: { Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    beforeEnd: () => { ctx.server.pairingTurnedOn(); },
  });
  assert.equal(flipped.status, 401);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!ctx.api.calls.some(call => call.includes('r-mid-switch')));

  // The same prompt with no switch is accepted, so the refusals above came from the switch.
  const accepted = await raw(ctx.base, {
    method: 'POST', path: `/api/sessions/${sessionId}/prompt`, body,
    headers: { Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  });
  assert.equal(accepted.status, 200);
});

test('revoking a device logs it out', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { cookie, headers } = await paired(ctx);
  const out = await ctx.post('/api/logout', {}, headers);
  assert.equal(out.status, 200);
  assert.equal((await fetch(`${ctx.base}/api/me`, { headers: { Cookie: cookie } })).status, 401);
});

test('live terminal streams one session\'s screen, only to a paired phone, and stops on unpair', async t => {
  const { Screens } = require('../phone/lib/screens');
  const screens = new Screens({ sendEvery: 0 });
  const ctx = await serve({ screens }); t.after(() => ctx.server.close());
  screens.output('s-claude', 'hello from claude\r\n');
  const refused = await fetch(`${ctx.base}/api/sessions/s-claude/screen`);
  assert.equal(refused.status, 401);
  const { cookie, headers } = await paired(ctx);
  assert.equal((await fetch(`${ctx.base}/api/sessions/s-dorm/screen`, { headers: { Cookie: cookie } })).status, 409);
  assert.equal((await fetch(`${ctx.base}/api/sessions/nope/screen`, { headers: { Cookie: cookie } })).status, 404);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${ctx.base}/api/sessions/s-claude/screen`, { headers: { Cookie: cookie }, signal: controller.signal });
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = response.body.getReader();
  let text = '';
  const until = async pattern => {
    while (!pattern.test(text)) {
      const { value, done } = await reader.read();
      if (done) return false;
      text += new TextDecoder().decode(value);
    }
    return true;
  };
  await until(/event: screen\ndata: .*hello from claude/);
  assert.equal(ctx.server.viewers, 0, 'a terminal stream does not count as an open page');
  screens.output('s-claude', 'second line\r\n');
  await until(/second line/);
  screens.output('s-open', 'other session\r\n');
  const logout = await ctx.post('/api/logout', {}, headers);
  assert.equal(logout.status, 200);
  assert.equal(await until(/never/), false, 'the stream ends when the phone is unpaired');
  assert.doesNotMatch(text, /other session/);
  assert.equal(screens.entries.get('s-claude').watchers.size, 0);
});

test('without the output event the live terminal answers 404', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { cookie } = await paired(ctx);
  const response = await fetch(`${ctx.base}/api/sessions/s-claude/screen`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 404);
  assert.match((await response.json()).error, /newer CliDeck/);
});

test('the terminal stream ends after telling the phone the session stopped', async t => {
  const { Screens } = require('../phone/lib/screens');
  const screens = new Screens({ sendEvery: 0 });
  const ctx = await serve({ screens }); t.after(() => ctx.server.close());
  const { cookie } = await paired(ctx);
  const response = await fetch(`${ctx.base}/api/sessions/s-claude/screen`, { headers: { Cookie: cookie } });
  const reader = response.body.getReader();
  let text = '';
  while (!/event: screen/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
  screens.retain(() => false);
  for (;;) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
  assert.match(text, /"ended":true/);
  assert.equal(ctx.server.screenClients.size, 0);
});

test('a backed-up terminal stream sends only the newest frame, in order, and nothing after the end', () => {
  const { EventEmitter } = require('node:events');
  const { screenWriter } = require('../phone/lib/http');
  const res = new EventEmitter();
  const written = []; let full = true, ended = false, finished = 0;
  res.write = text => { written.push(JSON.parse(text.split('data: ')[1]).lines[0]); return !full; };
  res.end = () => { ended = true; };
  const send = screenWriter(res, () => { finished += 1; });
  send({ lines: ['A'] });
  send({ lines: ['B'] });
  send({ lines: ['C'] });
  assert.deepEqual(written, ['A']);
  full = false;
  res.emit('drain');
  assert.deepEqual(written, ['A', 'C']);
  send({ lines: ['D'] });
  send({ ended: true, lines: ['E'] });
  send({ lines: ['F'] });
  res.emit('drain');
  assert.deepEqual(written, ['A', 'C', 'D', 'E']);
  assert.equal(ended, true);
  assert.equal(finished, 1);
});

test('the phone can list start options and start a session; cross-site starts are refused', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { headers, cookie } = await paired(ctx);
  const options = await (await fetch(`${ctx.base}/api/new-session`, { headers: { Cookie: cookie } })).json();
  assert.equal(options.projects[0].id, 'p1');
  const evil = await ctx.post('/api/sessions', { provider: 'codex', projectId: 'p1' }, { 'Content-Type': 'application/json', Origin: 'https://evil.example', Cookie: cookie });
  assert.equal(evil.status, 403);
  const bad = await ctx.post('/api/sessions', { provider: 'codex', projectId: 'nope' }, headers);
  assert.equal(bad.status, 409);
  const ok = await ctx.post('/api/sessions', { provider: 'codex', projectId: 'p1', name: 'From phone' }, headers);
  assert.equal(ok.status, 200);
  const { session } = await ok.json();
  assert.equal(ctx.hub.get(session.id).name, 'From phone');
  assert.equal(ctx.api.calls.filter(([name]) => name === 'createSession').length, 1);
});

test('the phone can press Esc in a session; cross-site presses are refused', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { headers, cookie } = await paired(ctx);
  const evil = await ctx.post('/api/sessions/s-claude/key', { key: 'escape' }, { 'Content-Type': 'application/json', Origin: 'https://evil.example', Cookie: cookie });
  assert.equal(evil.status, 403);
  const asked = await (await ctx.post('/api/sessions/s-claude/key', { key: 'escape' }, headers)).json();
  assert.equal(asked.ok, false); assert.match(asked.confirm, /Press Esc anyway/);
  assert.equal((await ctx.post('/api/sessions/s-claude/key', { key: 'escape', confirmed: true }, headers)).status, 200);
  assert.equal((await ctx.post('/api/sessions/s-claude/key', { key: ['escape'], confirmed: true }, headers)).status, 409);
  assert.equal((await ctx.post('/api/sessions/s-dorm/key', { key: 'escape', confirmed: true }, headers)).status, 409);
  assert.deepEqual(ctx.api.calls.filter(([name]) => name === 'writeInput'), [['writeInput', 's-claude', '\x1b']]);
});

test('the phone can close a session by name; cross-site closes are refused', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { headers, cookie } = await paired(ctx);
  const evil = await ctx.post('/api/sessions/s-claude/close', { name: 'Claude one' }, { 'Content-Type': 'application/json', Origin: 'https://evil.example', Cookie: cookie });
  assert.equal(evil.status, 403);
  assert.equal((await ctx.post('/api/sessions/s-claude/close', { name: 'wrong' }, headers)).status, 409);
  assert.equal((await ctx.post('/api/sessions/s-claude/close', { name: 'Claude one' }, headers)).status, 200);
  assert.deepEqual(ctx.api.calls.filter(([name]) => name === 'closeSession'), [['closeSession', 's-claude']]);
});
