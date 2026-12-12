const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { JsonStore } = require('../phone/lib/store');

const fresh = () => ({ version: 1, devices: [] });
const made = [];
const tempDir = () => { const dir = fs.mkdtempSync(join(os.tmpdir(), 'phone-store-test-')); made.push(dir); return dir; };
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

test('a missing file starts empty, and saving writes a private file', () => {
  const dir = tempDir();
  const store = new JsonStore(dir, 'phone.json', fresh);
  assert.equal(store.error, '');
  assert.deepEqual(store.value, fresh());
  store.value.devices.push({ id: 'd1' });
  store.save();
  const path = join(dir, 'phone.json');
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(new JsonStore(dir, 'phone.json', fresh).value.devices, [{ id: 'd1' }]);
  assert.deepEqual(fs.readdirSync(dir), ['phone.json'], 'no temporary file is left');
});

test('a file that cannot be read is left alone and never overwritten', () => {
  for (const content of ['{not json', '[1,2]', 'null']) {
    const dir = tempDir();
    fs.writeFileSync(join(dir, 'phone.json'), content);
    const store = new JsonStore(dir, 'phone.json', fresh);
    assert.match(store.error, /Cannot read .*left unchanged/);
    assert.throws(() => store.save(), /Cannot read/);
    assert.equal(fs.readFileSync(join(dir, 'phone.json'), 'utf8'), content);
  }
});

test('an oversized file is refused, and so is saving too much', () => {
  const dir = tempDir();
  fs.writeFileSync(join(dir, 'phone.json'), `{"pad":"${'x'.repeat(4 * 1024 * 1024)}"}`);
  assert.match(new JsonStore(dir, 'phone.json', fresh).error, /Cannot read/);
  const empty = new JsonStore(tempDir(), 'phone.json', fresh);
  empty.value.pad = 'x'.repeat(4 * 1024 * 1024);
  assert.throws(() => empty.save(), /storage is full/);
});

test('a failed save names the file and leaves no temporary file', () => {
  const dir = tempDir();
  const store = new JsonStore(dir, 'phone.json', fresh);
  // The temporary file is written, then the rename onto the real file fails.
  fs.mkdirSync(join(dir, 'phone.json', 'blocker'), { recursive: true });
  assert.throws(() => store.save(), /Cannot save .*phone\.json/);
  assert.deepEqual(fs.readdirSync(dir), ['phone.json']);
  assert.deepEqual(fs.readdirSync(join(dir, 'phone.json')), ['blocker'], 'the real file is untouched');

  const missing = new JsonStore(join(dir, 'gone'), 'phone.json', fresh);
  assert.throws(() => missing.save(), /Cannot save/);
});
