const fs = require('node:fs');
const { join } = require('node:path');

const MAX_BYTES = 4 * 1024 * 1024;

// One private JSON file, written atomically. A file that cannot be read is left
// untouched and the plugin refuses to overwrite it.
class JsonStore {
  constructor(dir, name, fresh) {
    this.path = join(dir, name);
    this.error = '';
    this.value = fresh();
    try {
      if (fs.statSync(this.path).size > MAX_BYTES) throw Error('too large');
      const parsed = JSON.parse(fs.readFileSync(this.path, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('invalid');
      this.value = { ...fresh(), ...parsed };
    } catch (error) {
      if (error.code !== 'ENOENT') this.error = `Cannot read ${this.path}. It was left unchanged; repair or remove it, then re-enable the plugin.`;
    }
  }

  save() {
    if (this.error) throw Error(this.error);
    const temp = `${this.path}.${process.pid}.tmp`;
    const data = JSON.stringify(this.value);
    if (Buffer.byteLength(data) > MAX_BYTES) throw Error('Phone plugin storage is full.');
    try {
      const fd = fs.openSync(temp, 'w', 0o600);
      try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, this.path);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch {}
      throw Error(`Cannot save ${this.path}: ${error.message}`);
    }
  }
}

module.exports = { JsonStore };
