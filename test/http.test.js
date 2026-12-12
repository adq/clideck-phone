const test = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { Hub } = require('../phone/lib/hub');
const { Auth } = require('../phone/lib/auth');
const { Push } = require('../phone/lib/push');
const { PhoneServer } = require('../phone/lib/http');
const { tempStore, fakeApi, manualTimers } = require('./helpers');

async function serve() {
  const api = fakeApi();
  const { store } = tempStore();
  const auth = new Auth(store);
  const push = new Push(store, { send: async () => 201 });
  let server;
  const hub = new Hub(api, { store, timers: manualTimers(), onChange: (kind, data) => server?.broadcast(kind, data) });
  await hub.start();
  server = new PhoneServer({ dir: join(__dirname, '..', 'phone'), hub, auth, push });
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
  assert.deepEqual(ctx.api.calls.findLast(([name]) => name === 'getTurns').slice(2), [5, 64000]);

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

test('revoking a device logs it out', async t => {
  const ctx = await serve(); t.after(() => ctx.server.close());
  const { cookie, headers } = await paired(ctx);
  const out = await ctx.post('/api/logout', {}, headers);
  assert.equal(out.status, 200);
  assert.equal((await fetch(`${ctx.base}/api/me`, { headers: { Cookie: cookie } })).status, 401);
});
