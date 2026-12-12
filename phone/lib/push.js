const https = require('node:https');
const { generateKeyPairSync, createPrivateKey, createPublicKey, sign, randomUUID } = require('node:crypto');

// Web push without a library. Pushes carry no payload, so no message encryption
// is needed: the service worker fetches the text from /api/push/pending when a
// push arrives. Only the VAPID signature (an ES256 JWT) is required.

// Apple's push service is left out: it rejects the placeholder VAPID subject.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];
const MAX_SUBSCRIPTIONS = 20;
const MAX_ITEMS = 30;
const ITEM_TTL_MS = 10 * 60 * 1000;

const b64url = buffer => Buffer.from(buffer).toString('base64url');

function validEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && PUSH_HOSTS.some(re => re.test(url.hostname)) && value.length <= 2000;
  } catch { return false; }
}

function makeVapid() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
}

function publicKeyOf(pem) {
  const jwk = createPublicKey(createPrivateKey(pem)).export({ format: 'jwk' });
  return b64url(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]));
}

function vapidJwt(pem, audience, subject, now = Date.now()) {
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64url(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const data = `${header}.${body}`;
  const signature = sign('sha256', Buffer.from(data), { key: createPrivateKey(pem), dsaEncoding: 'ieee-p1363' });
  return `${data}.${b64url(signature)}`;
}

function defaultSend(endpoint, headers) {
  return new Promise((resolve, reject) => {
    const request = https.request(endpoint, { method: 'POST', headers: { ...headers, 'Content-Length': '0' }, timeout: 15_000 }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('timeout', () => request.destroy(Error('Push service timed out.')));
    request.on('error', reject);
    request.end();
  });
}

class Push {
  constructor(store, { now = Date.now, send = defaultSend, log = () => {}, subject = 'mailto:clideck-phone@localhost.invalid' } = {}) {
    this.store = store; this.now = now; this.send = send; this.log = log; this.subject = subject;
    if (!store.value.vapid?.privateKey) { store.value.vapid = makeVapid(); store.save(); }
    if (!Array.isArray(store.value.subscriptions)) store.value.subscriptions = [];
    const allowed = store.value.subscriptions.filter(row => validEndpoint(row?.endpoint));
    if (allowed.length !== store.value.subscriptions.length) { store.value.subscriptions = allowed; store.save(); }
    this.publicKey = publicKeyOf(store.value.vapid.privateKey);
    this.items = [];          // recent notifications: { id, title, body, url, tag, at }
    this.delivered = new Map(); // deviceId -> Set of item ids already shown
  }

  get subscriptions() { return this.store.value.subscriptions; }

  subscribe(deviceId, subscription) {
    const endpoint = subscription?.endpoint;
    if (typeof endpoint !== 'string' || !validEndpoint(endpoint)) throw Error('This push service is not supported.');
    const others = this.subscriptions.filter(row => row.endpoint !== endpoint);
    if (others.length >= MAX_SUBSCRIPTIONS) throw Error('Too many push subscriptions.');
    this.store.value.subscriptions = [...others, { endpoint, deviceId, createdAt: this.now() }];
    this.store.save();
  }

  unsubscribe(deviceId, endpoint) {
    const before = this.subscriptions.length;
    this.store.value.subscriptions = this.subscriptions.filter(row => !(row.endpoint === endpoint && row.deviceId === deviceId));
    if (this.subscriptions.length !== before) this.store.save();
  }

  forgetDevice(deviceId) {
    this.store.value.subscriptions = this.subscriptions.filter(row => row.deviceId !== deviceId);
    this.delivered.delete(deviceId);
    this.store.save();
  }

  // Queue a notification and wake every subscribed phone.
  async notify({ title, body, url = '/', tag = 'clideck' }) {
    const item = { id: randomUUID(), title: String(title).slice(0, 120), body: String(body || '').slice(0, 400), url, tag, at: this.now() };
    this.items = [...this.items.filter(row => row.at > this.now() - ITEM_TTL_MS), item].slice(-MAX_ITEMS);
    const results = await Promise.allSettled(this.subscriptions.map(row => this.wake(row)));
    return results.filter(result => result.status === 'fulfilled' && result.value).length;
  }

  async wake(row) {
    const audience = new URL(row.endpoint).origin;
    const headers = {
      TTL: '3600', Urgency: 'high',
      Authorization: `vapid t=${vapidJwt(this.store.value.vapid.privateKey, audience, this.subject, this.now())}, k=${this.publicKey}`,
    };
    try {
      const status = await this.send(row.endpoint, headers);
      if (status === 404 || status === 410) {
        this.store.value.subscriptions = this.subscriptions.filter(value => value.endpoint !== row.endpoint);
        this.store.save();
        return false;
      }
      if (status < 200 || status >= 300) { this.log(`push service answered ${status}`); return false; }
      return true;
    } catch (error) {
      this.log(`push failed: ${error.message}`);
      return false;
    }
  }

  // Items this device has not shown yet. When every recent item was already
  // shown, the newest is returned again so the service worker can replace it
  // silently (a push must always show a notification).
  pending(deviceId) {
    const fresh = this.items.filter(row => row.at > this.now() - ITEM_TTL_MS);
    const seen = this.delivered.get(deviceId) || new Set();
    const unseen = fresh.filter(row => !seen.has(row.id));
    for (const row of unseen) seen.add(row.id);
    this.delivered.set(deviceId, new Set([...seen].filter(id => fresh.some(row => row.id === id))));
    if (unseen.length) return { items: unseen, repeat: false };
    return { items: fresh.slice(-1), repeat: true };
  }
}

module.exports = { Push, vapidJwt, publicKeyOf, makeVapid, validEndpoint };
