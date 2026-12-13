const { Screen } = require('./screen');

// Keeps a virtual screen for each live session, fed from CliDeck's raw terminal
// output, and sends the current lines to phones that are watching a session.
// Nothing is sent for a session nobody is watching.

const HISTORY_LINES = 400;
const SEND_LINES = 200;
const SEND_EVERY_MS = 500;
const SIZE_CHECK_MS = 5000;
const DEFAULT_SIZE = { cols: 120, rows: 40 };

function viewKey(view) { return `${view.cols}\n${view.lines.join('\n')}`; }

function newScreen(size) {
  return new Screen(size?.cols || DEFAULT_SIZE.cols, size?.rows || DEFAULT_SIZE.rows, HISTORY_LINES);
}

class Screens {
  constructor({ sizeOf = () => null, checkSize = async () => null, timers = { setTimeout, clearTimeout }, now = Date.now,
    sendEvery = SEND_EVERY_MS, sendLines = SEND_LINES, log = () => {} } = {}) {
    this.sizeOf = sizeOf; this.checkSize = checkSize; this.timers = timers; this.now = now;
    this.sendEvery = sendEvery; this.sendLines = sendLines; this.log = log;
    this.entries = new Map();
  }

  entry(id, size) {
    let entry = this.entries.get(id);
    if (!entry) {
      // watchers maps each send function to the key of the last view it got.
      entry = { screen: newScreen(size || this.sizeOf(id)), pid: null, version: 0, lastSentAt: 0,
        watchers: new Map(), timer: null, sizeCheckedAt: -Infinity, sizeChecking: false };
      this.entries.set(id, entry);
    }
    return entry;
  }

  // CliDeck reports a session's start, and repeats its details later. A new
  // process ID means the terminal restarted, so the old screen is dropped.
  started(id, { pid, cols, rows } = {}) {
    if (typeof id !== 'string' || !id) return;
    const size = Number(cols) > 0 && Number(rows) > 0 ? { cols: Number(cols), rows: Number(rows) } : null;
    const entry = this.entries.get(id);
    if (!entry) { this.entry(id, size).pid = pid || null; return; }
    if (pid && entry.pid && pid !== entry.pid) {
      entry.screen = newScreen(size || { cols: entry.screen.cols, rows: entry.screen.rows });
      entry.version += 1;
      this.schedule(entry);
    } else if (size) this.resize(id, size.cols, size.rows);
    if (pid) entry.pid = pid;
  }

  output(id, data) {
    if (typeof id !== 'string' || !id || typeof data !== 'string' || !data) return;
    const entry = this.entry(id);
    entry.screen.write(data);
    entry.version += 1;
    this.schedule(entry);
    // CliDeck does not report resizes to plugins, so active sessions are checked now and then.
    if (this.now() - entry.sizeCheckedAt >= SIZE_CHECK_MS) this.updateSize(id, entry);
  }

  async updateSize(id, entry) {
    if (entry.sizeChecking) return;
    entry.sizeChecking = true; entry.sizeCheckedAt = this.now();
    try {
      const size = await this.checkSize(id);
      if (size && this.entries.get(id) === entry) {
        // A session already running when the plugin started gets its process ID here.
        if (size.pid && !entry.pid) entry.pid = size.pid;
        this.resize(id, size.cols, size.rows);
      }
    } catch (error) { this.log(`phone screen size: ${error.message}`); }
    finally { entry.sizeChecking = false; }
  }

  resize(id, cols, rows) {
    const entry = this.entries.get(id);
    cols = Number(cols); rows = Number(rows);
    if (!entry || !(cols > 0) || !(rows > 0)) return;
    if (entry.screen.cols === Math.max(20, cols) && entry.screen.rows === Math.max(5, rows)) return;
    entry.screen.resize(cols, rows);
    entry.version += 1;
    this.schedule(entry);
  }

  // Drops the screen of a session that closed or stopped, and tells its watchers.
  forget(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.timers.clearTimeout(entry.timer);
    this.entries.delete(id);
    for (const send of [...entry.watchers.keys()]) send({ ended: true, lines: [], cols: entry.screen.cols });
    entry.watchers.clear();
  }

  // Keeps only the sessions for which keep(id) is true.
  retain(keep) {
    for (const id of [...this.entries.keys()]) if (!keep(id)) this.forget(id);
  }

  // The rows on a session's screen now (no scrollback), or null when nothing has been seen.
  visibleLines(id) {
    const entry = this.entries.get(id);
    return entry ? entry.screen.visibleLines() : null;
  }

  view(entry) {
    return { lines: entry.screen.lines().slice(-this.sendLines), cols: entry.screen.cols };
  }

  // Sends the current screen at once, then each change, at most every sendEvery ms.
  // Returns a function that stops watching.
  watch(id, send) {
    const entry = this.entry(id);
    const view = this.view(entry);
    entry.watchers.set(send, viewKey(view));
    send(view);
    this.updateSize(id, entry);
    return () => {
      entry.watchers.delete(send);
      if (!entry.watchers.size) { this.timers.clearTimeout(entry.timer); entry.timer = null; }
    };
  }

  schedule(entry) {
    if (!entry.watchers.size || entry.timer) return;
    const wait = Math.max(0, entry.lastSentAt + this.sendEvery - this.now());
    entry.timer = this.timers.setTimeout(() => { entry.timer = null; this.flush(entry); }, wait);
    entry.timer?.unref?.();
  }

  // A watcher whose text is unchanged, after a colour change or a repaint, gets nothing.
  flush(entry) {
    if (!entry.watchers.size) return;
    const view = this.view(entry);
    const key = viewKey(view);
    entry.lastSentAt = this.now();
    for (const [send, last] of [...entry.watchers]) {
      if (last === key || !entry.watchers.has(send)) continue;
      entry.watchers.set(send, key);
      send(view);
    }
  }
}

module.exports = { Screens };
