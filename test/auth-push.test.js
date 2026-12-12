const test = require('node:test');
const assert = require('node:assert/strict');
const { createPublicKey, verify } = require('node:crypto');
const { Auth, sessionCookie, CODE_ALPHABET } = require('../phone/lib/auth');
const { Push, vapidJwt, validEndpoint } = require('../phone/lib/push');
const { tempStore } = require('./helpers');

test('pairing code works once and only for its holder', () => {
  const { store } = tempStore();
  const auth = new Auth(store);
  assert.throws(() => auth.pair('ANYTHING', 'x'), /No pairing code/);
  const { code } = auth.createCode();
  assert.equal(code.length, 8);
  assert.ok([...code].every(char => CODE_ALPHABET.includes(char)));
  assert.throws(() => auth.pair('WRONG123', 'x'), /not right/);
  const { device, token } = auth.pair(code.toLowerCase(), 'Pixel');
  assert.equal(device.name, 'Pixel');
  assert.ok(!JSON.stringify(store.value).includes(token), 'token is stored only as a hash');
  assert.equal(auth.identify(`other=1; clideck_phone=${token}`).id, device.id);
  assert.equal(auth.identify('clideck_phone=nope'), null);
  assert.throws(() => auth.pair(code, 'again'), /No pairing code/);
  assert.match(sessionCookie(token), /HttpOnly; SameSite=Lax; .*Secure/);
  assert.equal(auth.revoke(device.id), true);
  assert.equal(auth.identify(`clideck_phone=${token}`), null);
});

test('pairing code is destroyed after five wrong attempts', () => {
  const { store } = tempStore();
  const auth = new Auth(store);
  const { code } = auth.createCode();
  for (let i = 0; i < 4; i++) assert.throws(() => auth.pair('ZZZZZZZZ'), /not right/);
  assert.throws(() => auth.pair('ZZZZZZZZ'), /not right/);
  assert.throws(() => auth.pair(code), /Too many wrong codes/);
});

test('pairing code expires after 10 minutes', () => {
  const { store } = tempStore();
  let now = 0;
  const auth = new Auth(store, { now: () => now });
  const { code } = auth.createCode();
  now = 10 * 60 * 1000 + 1;
  assert.throws(() => auth.pair(code), /No pairing code/);
});

test('VAPID JWT is a valid ES256 signature over the claims', () => {
  const { store } = tempStore();
  const push = new Push(store);
  const jwt = vapidJwt(store.value.vapid.privateKey, 'https://fcm.googleapis.com', 'mailto:a@b.invalid', 1_700_000_000_000);
  const [header, body, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(Buffer.from(body, 'base64url'));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.exp, 1_700_000_000 + 12 * 3600);
  const raw = Buffer.from(push.publicKey, 'base64url');
  assert.equal(raw.length, 65);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${header}.${body}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
});

test('push wakes subscribers, drops expired ones, and hands each device its items once', async () => {
  const { store } = tempStore();
  const sent = [];
  const push = new Push(store, { send: async (endpoint, headers) => { sent.push([endpoint, headers]); return endpoint.includes('gone') ? 410 : 201; } });
  assert.throws(() => push.subscribe('d1', { endpoint: 'https://evil.example/push' }), /not supported/);
  assert.throws(() => push.subscribe('d1', { endpoint: 'http://fcm.googleapis.com/fcm/send/x' }), /not supported/);
  push.subscribe('d1', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' });
  push.subscribe('d2', { endpoint: 'https://fcm.googleapis.com/fcm/send/gone' });
  const woke = await push.notify({ title: 'S needs you', body: 'Allow?', tag: 's1', url: '/#/s/s1' });
  assert.equal(woke, 1);
  assert.equal(push.subscriptions.length, 1);
  assert.match(sent[0][1].Authorization, /^vapid t=[^.]+\.[^.]+\.[^,]+, k=/);
  assert.equal(sent[0][1].TTL, '3600');

  const first = push.pending('d1');
  assert.equal(first.repeat, false);
  assert.equal(first.items[0].title, 'S needs you');
  const second = push.pending('d1');
  assert.equal(second.repeat, true);
  assert.equal(second.items.length, 1);
  assert.equal(push.pending('d2').repeat, false);
});

test('endpoint allowlist covers the main push services', () => {
  assert.ok(validEndpoint('https://fcm.googleapis.com/fcm/send/x'));
  assert.ok(validEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x'));
  assert.ok(!validEndpoint('https://web.push.apple.com/x'), 'Apple rejects the placeholder VAPID subject');
  assert.ok(!validEndpoint('https://fcm.googleapis.com.evil.com/x'));
  assert.ok(!validEndpoint('https://fcm.googleapis.com:8443/x'));
  assert.ok(validEndpoint('https://jmt17.google.com/fcm/send/x'));
  assert.ok(!validEndpoint('https://jmt17.google.com.evil.com/x'));
  assert.ok(!validEndpoint('https://evil.google.com/x'));
  assert.ok(!validEndpoint('https://127.0.0.1/x'));
});

test('a refused subscription names the reason in the log and the error', () => {
  const { store } = tempStore();
  const logs = [];
  const push = new Push(store, { send: async () => 201, log: line => logs.push(line) });
  const cases = [
    ['https://jmt17.google.com.evil.com/x', /unsupported push service jmt17\.google\.com\.evil\.com/],
    ['http://fcm.googleapis.com/fcm/send/x', /not https/],
    ['https://fcm.googleapis.com:8443/x', /port 8443/],
    ['https://fcm.googleapis.com/' + 'x'.repeat(2000), /too long/],
  ];
  for (const [endpoint, reason] of cases) {
    assert.throws(() => push.subscribe('d1', { endpoint }), error => error.status === 400 && reason.test(error.message));
    assert.match(logs.at(-1), reason);
  }
  assert.equal(push.subscriptions.length, 0);
  for (let i = 0; i < 20; i++) push.subscribe('d1', { endpoint: `https://fcm.googleapis.com/fcm/send/${i}` });
  assert.throws(() => push.subscribe('d1', { endpoint: 'https://fcm.googleapis.com/fcm/send/new' }),
    error => error.status === 400 && /Too many/.test(error.message));
  assert.match(logs.at(-1), /already 20 subscriptions/);
});

test('stored subscriptions the allowlist refuses are dropped on load', () => {
  const { store } = tempStore({ subscriptions: [{ endpoint: 'https://web.push.apple.com/x', deviceId: 'd' }, { endpoint: 'https://fcm.googleapis.com/fcm/send/y', deviceId: 'd' }] });
  const push = new Push(store);
  assert.deepEqual(push.subscriptions.map(row => row.endpoint), ['https://fcm.googleapis.com/fcm/send/y']);
});

test('a phone seen after an hour has its last-seen time updated, and revoking an unknown phone does nothing', () => {
  const { store } = tempStore();
  let now = 1_000_000;
  const auth = new Auth(store, { now: () => now });
  const { code } = auth.createCode();
  const { device, token } = auth.pair(code, 'Phone');
  const cookie = `clideck_phone=${token}`;
  assert.equal(auth.identify(cookie)?.id, device.id);
  now += 61 * 60 * 1000;
  assert.equal(auth.identify(cookie).lastSeenAt, now);
  const reopened = JSON.parse(require('node:fs').readFileSync(store.path, 'utf8'));
  assert.equal(reopened.devices[0].lastSeenAt, now, 'the new time is saved');
  assert.equal(auth.identify('clideck_phone=wrong'), null);
  assert.equal(auth.revoke('nobody'), false);
  assert.equal(auth.revoke(device.id), true);
  assert.equal(auth.identify(cookie), null);
});

test('a push service error or failure is logged and counts as not delivered', async () => {
  const { store } = tempStore();
  const logs = [];
  let answer = async () => 500;
  const push = new Push(store, { send: (...args) => answer(...args), log: line => logs.push(line) });
  push.subscribe('d1', { endpoint: 'https://fcm.googleapis.com/fcm/send/a' });
  assert.equal(await push.notify({ title: 'T' }), 0);
  assert.match(logs.at(-1), /answered 500/);
  answer = async () => { throw Error('network down'); };
  assert.equal(await push.notify({ title: 'T' }), 0);
  assert.match(logs.at(-1), /push failed: network down/);
  assert.equal(push.subscriptions.length, 1, 'the subscription is kept for next time');
});

test('a phone can only remove its own subscription', () => {
  const { store } = tempStore();
  const push = new Push(store, { send: async () => 201 });
  push.subscribe('d1', { endpoint: 'https://fcm.googleapis.com/fcm/send/a' });
  push.unsubscribe('d2', 'https://fcm.googleapis.com/fcm/send/a');
  assert.equal(push.subscriptions.length, 1);
  push.unsubscribe('d1', 'https://fcm.googleapis.com/fcm/send/a');
  assert.equal(push.subscriptions.length, 0);
});
