const http = require('node:http');
const fs = require('node:fs');
const { join } = require('node:path');
const { sessionCookie } = require('./auth');

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'],
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
  + "manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MAX_BODY = 64 * 1024;
const HEARTBEAT_MS = 25_000;

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) { reject(Object.assign(Error('Expected JSON.'), { status: 415 })); return; }
    let size = 0; const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(Object.assign(Error('Request too large.'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(Error('Invalid JSON.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// In open mode there is no login, so the Host header must name this computer:
// an IPv4 address, localhost, or a configured name (IPv6 addresses are not accepted). That stops a web page from
// reaching the page under its own domain name (DNS rebinding).
function allowedHost(req, names) {
  const host = String(req.headers.host || '').toLowerCase();
  const name = host.replace(/:\d+$/, '').replace(/\.$/, '');
  if (!name) return false;
  return name === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(name) || names.includes(name);
}

// A state-changing request must come from this page: same origin as the Host it was sent to.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return req.headers['sec-fetch-site'] === 'same-origin';
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// Writes screen frames to one stream. While the connection is backed up, only
// the newest frame is kept and sent when it drains, so frames never arrive out
// of order. The ended frame is the last one; the stream closes after it.
function screenWriter(res, finish) {
  let blocked = false, pending = null, done = false;
  const write = view => { blocked = !res.write(`event: screen\ndata: ${JSON.stringify(view)}\n\n`); };
  res.on('drain', () => {
    blocked = false;
    if (pending && !done) { const view = pending; pending = null; write(view); }
  });
  return view => {
    if (done) return;
    if (view.ended) { done = true; pending = null; write(view); finish(); res.end(); return; }
    if (blocked) pending = view; else write(view);
  };
}

const OPEN_DEVICE = Object.freeze({ id: 'open', name: 'Any browser (pairing off)' });

class PhoneServer {
  constructor({ dir, hub, auth, push, screens = null, log = () => {}, requirePairing = () => true, allowedHosts = () => [] }) {
    this.dir = dir; this.hub = hub; this.auth = auth; this.push = push; this.screens = screens; this.log = log;
    this.requirePairing = requirePairing; this.allowedHosts = allowedHosts;
    this.pairingEpoch = 0; // goes up each time pairing is turned on
    this.clients = new Set(); // { res, device }
    this.screenClients = new Set(); // { res, device, stop }: live terminal streams, not counted as viewers
    this.server = http.createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: 30_000 },
      (req, res) => this.handle(req, res).catch(error => {
        if (!res.headersSent) sendJson(res, error.status || 500, { error: error.status ? error.message : 'Internal error.' });
        else res.end();
        if (!error.status) this.log(`phone http: ${error.stack || error.message}`);
      }));
    this.heartbeat = setInterval(() => {
      this.broadcastRaw(': keep-alive\n\n');
      for (const client of this.screenClients) client.res.write(': keep-alive\n\n');
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  listen(port) {
    return new Promise((resolve, reject) => {
      const onError = error => { this.server.off('listening', onListening); reject(error); };
      const onListening = () => { this.server.off('error', onError); resolve(this.server.address().port); };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, '127.0.0.1');
    });
  }

  async close() {
    clearInterval(this.heartbeat);
    for (const client of this.clients) client.res.end();
    this.clients.clear();
    for (const client of this.screenClients) { client.stop(); client.res.end(); }
    this.screenClients.clear();
    const closed = new Promise(resolve => this.server.close(() => resolve()));
    this.server.closeAllConnections?.();
    await closed;
  }

  get viewers() { return this.clients.size; }

  broadcastRaw(text) {
    for (const client of this.clients) client.res.write(text);
  }

  broadcast(event, data) {
    this.broadcastRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  // Called when pairing is turned on: open-mode requests already in progress are refused.
  pairingTurnedOn() { this.pairingEpoch += 1; this.disconnectDevice(OPEN_DEVICE.id); }

  disconnectDevice(deviceId) {
    for (const client of [...this.clients]) if (client.device.id === deviceId) { client.res.end(); this.clients.delete(client); }
    for (const client of [...this.screenClients]) if (client.device.id === deviceId) { client.stop(); client.res.end(); this.screenClients.delete(client); }
  }

  async handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', CSP);
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const pairing = this.requirePairing();
    if (!pairing && !allowedHost(req, this.allowedHosts())) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('This host name is not allowed. Add it to Allowed host names in the Phone settings.');
      return;
    }

    if (req.method === 'GET' && STATIC[path]) return this.serveStatic(res, ...STATIC[path]);

    if (!path.startsWith('/api/') && path !== '/events') { res.writeHead(404); res.end('Not found'); return; }
    if (req.method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { error: 'Cross-site request refused.' });

    if (path === '/api/pair' && req.method === 'POST') {
      if (!pairing) return sendJson(res, 409, { error: 'Pairing is off: Access is set to Trusted network in the Phone settings.' });
      const body = await readJson(req);
      try {
        const { device, token } = this.auth.pair(body.code, body.name);
        res.setHeader('Set-Cookie', sessionCookie(token));
        return sendJson(res, 200, { ok: true, device: { id: device.id, name: device.name } });
      } catch (error) { return sendJson(res, 401, { error: error.message }); }
    }

    // With pairing off, every browser that can reach the page shares one open device.
    const device = pairing ? this.auth.identify(req.headers.cookie) : OPEN_DEVICE;
    if (!device) return sendJson(res, 401, { error: 'Pair this phone first.', pair: true });
    // Access is decided before the body arrives; if pairing was turned on meanwhile, refuse.
    const epoch = this.pairingEpoch;
    const readBody = async () => {
      const body = await readJson(req);
      if (!pairing && (this.requirePairing() || this.pairingEpoch !== epoch)) throw Object.assign(Error('Pairing is now required. Reload the page.'), { status: 401 });
      return body;
    };

    if (path === '/events' && req.method === 'GET') return this.events(req, res, device);
    if (path === '/api/me' && req.method === 'GET') {
      return sendJson(res, 200, { device: { id: device.id, name: device.name }, pairing, vapidPublicKey: this.push.publicKey });
    }
    if (path === '/api/sessions' && req.method === 'GET') return sendJson(res, 200, { sessions: this.hub.list() });
    if (path === '/api/push/subscribe' && req.method === 'POST') {
      const body = await readBody();
      this.push.subscribe(device.id, body?.subscription);
      return sendJson(res, 200, { ok: true });
    }
    if (path === '/api/push/unsubscribe' && req.method === 'POST') {
      const body = await readBody();
      this.push.unsubscribe(device.id, String(body?.endpoint || ''));
      return sendJson(res, 200, { ok: true });
    }
    if (path === '/api/push/pending' && req.method === 'GET') return sendJson(res, 200, this.push.pending(device.id));
    if (path === '/api/logout' && req.method === 'POST') {
      if (!pairing) return sendJson(res, 409, { error: 'Pairing is off: Access is set to Trusted network in the Phone settings.' });
      this.push.forgetDevice(device.id);
      this.auth.revoke(device.id);
      this.disconnectDevice(device.id);
      res.setHeader('Set-Cookie', sessionCookie('').replace('Max-Age=31536000', 'Max-Age=0'));
      return sendJson(res, 200, { ok: true });
    }

    if (path === '/api/new-session' && req.method === 'GET') {
      try { return sendJson(res, 200, await this.hub.createOptions()); }
      catch (error) { return sendJson(res, 502, { error: error.message }); }
    }
    if (path === '/api/sessions' && req.method === 'POST') {
      const body = await readBody();
      const allowed = () => pairing || (!this.requirePairing() && this.pairingEpoch === epoch);
      try { return sendJson(res, 200, { session: await this.hub.create(body || {}, { allowed }) }); }
      catch (error) { return sendJson(res, error.status || 409, { error: error.message }); }
    }

    const match = /^\/api\/sessions\/([a-zA-Z0-9-]{1,100})\/(turns|screen|prompt|choose|clear|key|close)$/.exec(path);
    if (!match) return sendJson(res, 404, { error: 'Not found.' });
    const [, sessionId, action] = match;

    if (action === 'turns' && req.method === 'GET') {
      const count = Math.min(100, Math.max(1, Number(url.searchParams.get('count')) || 40));
      try { return sendJson(res, 200, { session: this.hub.get(sessionId), turns: await this.hub.getTurns(sessionId, count) }); }
      catch (error) { return sendJson(res, 404, { error: error.message }); }
    }
    if (action === 'screen' && req.method === 'GET') return this.screenStream(req, res, device, sessionId);
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
    const body = await readBody();
    if (action === 'prompt') {
      try { return sendJson(res, 200, { request: this.hub.submit(sessionId, body.requestId, body.text) }); }
      catch (error) { return sendJson(res, 409, { error: error.message }); }
    }
    if (action === 'choose') {
      const result = await this.hub.choose(sessionId, String(body.promptId || ''), String(body.value || ''));
      return sendJson(res, result.ok ? 200 : 409, result.ok ? result : { error: result.message, ...result });
    }
    if (action === 'close') {
      try { return sendJson(res, 200, await this.hub.closeSession(sessionId, body?.name)); }
      catch (error) { return sendJson(res, 409, { error: error.message }); }
    }
    if (action === 'key') {
      try { return sendJson(res, 200, await this.hub.pressKey(sessionId, body?.key, { confirmed: body?.confirmed === true })); }
      catch (error) { return sendJson(res, 409, { error: error.message }); }
    }
    if (action === 'clear') {
      try { return sendJson(res, 200, { request: this.hub.clear(String(body.requestId || '')) }); }
      catch (error) { return sendJson(res, 409, { error: error.message }); }
    }
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  serveStatic(res, file, type) {
    fs.readFile(join(this.dir, 'public', file), (error, data) => {
      if (error) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache',
        ...(file === 'sw.js' && { 'Service-Worker-Allowed': '/' }) });
      res.end(data);
    });
  }

  events(req, res, device) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive',
      'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    res.write(`event: snapshot\ndata: ${JSON.stringify({ sessions: this.hub.list() })}\n\n`);
    const client = { res, device };
    this.clients.add(client);
    req.on('close', () => this.clients.delete(client));
  }

  // The live terminal of one session, as plain text lines, while the phone shows it.
  screenStream(req, res, device, sessionId) {
    if (!this.screens) return sendJson(res, 404, { error: 'The live terminal needs a newer CliDeck.' });
    if (!this.hub.get(sessionId)) return sendJson(res, 404, { error: 'Session no longer exists.' });
    if (!this.hub.isLive(sessionId)) return sendJson(res, 409, { error: 'The session is not running.' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive',
      'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    const client = { res, device, stop: () => {} };
    this.screenClients.add(client);
    const finish = () => { client.stop(); this.screenClients.delete(client); };
    client.stop = this.screens.watch(sessionId, screenWriter(res, finish));
    req.on('close', finish);
  }
}

module.exports = { OPEN_DEVICE, PhoneServer, sameOrigin, allowedHost, screenWriter };
