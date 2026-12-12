const { randomBytes, randomUUID, createHash, timingSafeEqual } = require('node:crypto');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_ATTEMPTS = 5;
const MAX_DEVICES = 20;
const COOKIE = 'clideck_phone';

const hash = value => createHash('sha256').update(value).digest('hex');
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const clean = (value, max) => String(value || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);

function makeCode() {
  const bytes = randomBytes(CODE_LENGTH);
  let code = '';
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return code;
}

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return '';
}

// Devices live in the plugin's store as { id, name, tokenHash, createdAt, lastSeenAt }.
// Only the hash of each long-lived token is kept. One pairing code exists at a time.
class Auth {
  constructor(store, { now = Date.now } = {}) {
    this.store = store;
    this.now = now;
    this.pairing = null;
    if (!Array.isArray(store.value.devices)) store.value.devices = [];
  }

  get devices() { return this.store.value.devices; }

  createCode() {
    const code = makeCode();
    this.pairing = { code, expiresAt: this.now() + CODE_TTL_MS, attempts: 0 };
    return { code, expiresAt: this.pairing.expiresAt };
  }

  // Returns { device, token } or throws a user-facing error.
  pair(code, name) {
    const pairing = this.pairing;
    const normalized = clean(code, 40).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!pairing || pairing.expiresAt <= this.now()) {
      this.pairing = null;
      throw Error('No pairing code is active. Create one on the computer with clideck phone/pair.');
    }
    pairing.attempts += 1;
    if (pairing.attempts > CODE_ATTEMPTS) {
      this.pairing = null;
      throw Error('Too many wrong codes. Create a new pairing code on the computer.');
    }
    if (!same(normalized, pairing.code)) throw Error('That code is not right. Check it and try again.');
    if (this.devices.length >= MAX_DEVICES) throw Error('Too many paired phones. Revoke one with clideck phone/devices revoke <id>.');
    this.pairing = null;
    const token = randomBytes(32).toString('base64url');
    const device = { id: randomUUID(), name: clean(name, 80) || 'Phone', tokenHash: hash(token), createdAt: this.now(), lastSeenAt: this.now() };
    this.devices.push(device);
    this.store.save();
    return { device, token };
  }

  // The device a request's cookie belongs to, or null.
  identify(cookieHeader) {
    const token = readCookie(cookieHeader, COOKIE);
    if (!token || token.length > 100) return null;
    const tokenHash = hash(token);
    const device = this.devices.find(row => same(row.tokenHash, tokenHash));
    if (!device) return null;
    if (this.now() - device.lastSeenAt > 60 * 60 * 1000) {
      device.lastSeenAt = this.now();
      try { this.store.save(); } catch {}
    }
    return device;
  }

  revoke(id) {
    const before = this.devices.length;
    this.store.value.devices = this.devices.filter(row => row.id !== id);
    if (this.devices.length === before) return false;
    this.store.save();
    return true;
  }

  list() {
    return this.devices.map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt }));
  }
}

// Secure is always set: the phone reaches the page over HTTPS through tailscale serve,
// and browsers accept Secure cookies from http://127.0.0.1 for local testing.
function sessionCookie(token) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000; Secure`;
}

module.exports = { Auth, sessionCookie, readCookie, makeCode, COOKIE, CODE_ALPHABET };
