const test = require('node:test');
const assert = require('node:assert/strict');
const { Screens } = require('../phone/lib/screens');
const { manualTimers } = require('./helpers');

function setup(options = {}) {
  const timers = manualTimers();
  let now = 1000;
  const screens = new Screens({ timers, now: () => now, sendEvery: 500, ...options });
  return { screens, timers, tick: ms => { now += ms; } };
}

test('draws output on a virtual screen, including redraws that move the cursor', () => {
  const { screens } = setup({ sizeOf: () => ({ cols: 40, rows: 10 }) });
  const sent = [];
  screens.output('a', 'first\r\nWorking 1s\r\n');
  screens.output('a', '\x1b[1A\x1b[2KWorking 2s\r\n');
  screens.watch('a', view => sent.push(view));
  assert.deepEqual(sent[0], { lines: ['first', 'Working 2s'], cols: 40 });
});

test('sends nothing for a session nobody watches', async () => {
  const { screens, timers } = setup();
  screens.output('a', 'hello');
  assert.equal(timers.size, 0);
});

test('sends changes at most every half second, and only when the screen changed', async () => {
  const { screens, timers, tick } = setup();
  const sent = [];
  const stop = screens.watch('a', view => sent.push(view.lines.join('|')));
  await timers.flush(); // the size check
  assert.deepEqual(sent, ['']);
  screens.output('a', 'one\r\n');
  screens.output('a', 'two\r\n');
  await timers.flush();
  assert.deepEqual(sent, ['', 'one|two']);
  tick(100);
  screens.output('a', 'three\r\n');
  assert.ok(screens.entries.get('a').timer, 'waits for the next slot');
  assert.equal(sent.length, 2);
  tick(400);
  await timers.flush();
  assert.deepEqual(sent, ['', 'one|two', 'one|two|three']);
  stop();
  assert.equal(timers.size, 0, 'no send is left once nobody watches');
  screens.output('a', 'four\r\n');
  assert.equal(timers.size, 0);
});

test('only the newest lines are sent', () => {
  const { screens } = setup({ sendLines: 3, sizeOf: () => ({ cols: 40, rows: 5 }) });
  screens.output('a', Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\r\n'));
  let view;
  screens.watch('a', value => { view = value; });
  assert.deepEqual(view.lines, ['line 17', 'line 18', 'line 19']);
});

test('checks the session size when watched, and tells watchers when the session ends', async () => {
  const size = { cols: 30, rows: 6 };
  const { screens, timers } = setup({ sizeOf: () => ({ cols: 80, rows: 24 }), checkSize: async () => size });
  screens.output('a', 'x');
  const sent = [];
  screens.watch('a', view => sent.push(view));
  await timers.flush();
  assert.equal(screens.entries.get('a').screen.cols, 30);
  screens.retain(id => id !== 'a');
  assert.deepEqual(sent.at(-1), { ended: true, lines: [], cols: 30 });
  assert.equal(screens.entries.has('a'), false);
  assert.equal(timers.size, 0);
});

test('checks the size of an active session at most every five seconds, one check at a time', async () => {
  const { screens, tick } = setup();
  let checks = 0, release;
  screens.checkSize = () => { checks += 1; return new Promise(resolve => { release = resolve; }); };
  screens.output('a', 'one');
  screens.output('a', 'two');
  assert.equal(checks, 1);
  tick(6000);
  screens.output('a', 'three');
  assert.equal(checks, 1, 'the first check is still running');
  release({ cols: 50, rows: 10 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(screens.entries.get('a').screen.cols, 50);
  screens.output('a', 'four');
  assert.equal(checks, 2, 'the last check started over five seconds ago');
  screens.output('a', 'five');
  assert.equal(checks, 2, 'one check at a time');
  release(null);
  await new Promise(resolve => setImmediate(resolve));
  screens.output('a', 'six');
  assert.equal(checks, 2, 'checked less than five seconds ago');
});

test('a repaint that leaves the text unchanged sends nothing', async () => {
  const { screens, timers, tick } = setup();
  const sent = [];
  screens.watch('a', view => sent.push(view.lines.join('|')));
  screens.output('a', 'same');
  await timers.flush();
  tick(1000);
  screens.output('a', '\r\x1b[31msame\x1b[0m');
  await timers.flush();
  assert.deepEqual(sent, ['', 'same']);
});

test('a restarted terminal starts from a clean screen; repeated details only resize', async () => {
  const { screens, timers } = setup();
  const sent = [];
  screens.started('a', { pid: 10, cols: 40, rows: 10 });
  screens.output('a', 'old process\r\n\x1b[');
  screens.watch('a', view => sent.push(view.lines.join('|')));
  screens.started('a', { pid: 10, cols: 60, rows: 10 });
  assert.equal(screens.entries.get('a').screen.cols, 60);
  assert.match(sent.at(-1), /old process/);
  screens.started('a', { pid: 11, cols: 60, rows: 10 });
  screens.output('a', 'new');
  await timers.flush();
  assert.equal(sent.at(-1), 'new', 'old text and half-read escape codes are gone');
});

test('a huge scroll count does not stall the screen', () => {
  const { screens } = setup({ sizeOf: () => ({ cols: 40, rows: 5 }) });
  const started = Date.now();
  screens.output('a', 'top\x1b[999999999S');
  assert.ok(Date.now() - started < 1000);
});

test('a phone that reopens the terminal still gets a change back to earlier text', async () => {
  const { screens, timers, tick } = setup({ sizeOf: () => ({ cols: 40, rows: 5 }) });
  const first = [];
  screens.output('a', 'A');
  const stop = screens.watch('a', view => first.push(view.lines.join('|')));
  stop();
  screens.output('a', '\rB');
  const second = [];
  screens.watch('a', view => second.push(view.lines.join('|')));
  tick(1000);
  screens.output('a', '\rA');
  await timers.flush();
  assert.deepEqual(second, ['B', 'A']);
});

test('a session already running when the plugin starts gets its process ID from the size check', async () => {
  const { screens, timers } = setup({ checkSize: async () => ({ cols: 40, rows: 5, pid: 7 }) });
  const sent = [];
  screens.output('a', 'old');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(screens.entries.get('a').pid, 7);
  screens.watch('a', view => sent.push(view.lines.join('|')));
  screens.started('a', { pid: 8, cols: 40, rows: 5 });
  await timers.flush();
  assert.equal(sent.at(-1), '');
});

test('an endless escape sequence is dropped instead of growing', () => {
  const { screens } = setup();
  screens.output('a', `\x1b[${'1;'.repeat(10000)}`);
  const screen = screens.entries.get('a').screen;
  assert.ok(screen.sequence.length <= 256);
  screens.output('a', 'after');
  assert.match(screen.lines().join('\n'), /after/);
});
