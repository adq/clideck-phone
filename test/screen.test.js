const test = require('node:test');
const assert = require('node:assert/strict');
const { Screen } = require('../phone/lib/screen');
const { wcwidth, isRegionalIndicator } = require('../phone/lib/wcwidth');

// The first five tests are CliDeck core's own tests for these files, from
// test/screen.test.js at commit 47e1e85 (core has since moved its tests out of
// its public source tree).

test('screen applies carriage-return rewrites', () => {
  const screen = new Screen(80, 8);
  screen.write('Working...\r\x1b[KDone\r\n');
  assert(screen.lines().includes('Done'));
  assert(!screen.lines().includes('Working...'));
});

test('wcwidth counts terminal cells for wide and zero-width code points', () => {
  assert.equal(wcwidth('A'), 1);
  assert.equal(wcwidth('界'), 2);
  assert.equal(wcwidth('Ｗ'), 2);
  assert.equal(wcwidth('🚀'), 2);
  assert.equal(wcwidth('\u0301'), 0);
  assert.equal(wcwidth('\u200d'), 0);
});

test('screen wraps wide glyphs at cell boundaries without splitting them', () => {
  const fits = new Screen(20, 5);
  fits.write(`${'a'.repeat(18)}界Z`);
  assert.deepEqual(fits.lines(), [`${'a'.repeat(18)}界`, 'Z']);

  const wraps = new Screen(20, 5);
  wraps.write(`${'a'.repeat(19)}界Z`);
  assert.deepEqual(wraps.lines(), ['a'.repeat(19), '界Z']);

  const emojiPresentation = new Screen(20, 5);
  emojiPresentation.write(`${'a'.repeat(19)}❤️Z`);
  assert.deepEqual(emojiPresentation.lines(), ['a'.repeat(19), '❤️Z']);
});

test('screen keeps combining marks and joined emoji in one display cell cluster', () => {
  const screen = new Screen(40, 5);
  screen.write('A\u0301B 👩\u200d💻 ❤️ 🇯🇵!');
  assert.deepEqual(screen.lines(), ['ÁB 👩‍💻 ❤️ 🇯🇵!']);
  assert.equal(screen.x, 12);
});

test('screen overwrites both cells occupied by a wide glyph', () => {
  const screen = new Screen(20, 5);
  screen.write('界X\rA');
  assert.deepEqual(screen.lines(), ['A X']);
});


// ---- tests added in the plugin ----------------------------------------------

const drawn = (write, cols = 20, rows = 5) => { const screen = new Screen(cols, rows); screen.write(write); return screen.lines(); };

test('cursor moves place text where the codes say', () => {
  assert.deepEqual(drawn('abc\x1b[2DX'), ['aXc']);
  assert.deepEqual(drawn('a\x1b[3CX'), ['a   X']);
  assert.deepEqual(drawn('one\r\ntwo\x1b[AX'), ['oneX', 'two']);
  assert.deepEqual(drawn('top\x1b[2BX'), ['top', '', '   X']);
  assert.deepEqual(drawn('abcdef\x1b[3GX'), ['abXdef']);
  assert.deepEqual(drawn('\x1b[2;4HX'), ['', '   X']);
  assert.deepEqual(drawn('\x1b[3;2fY'), ['', '', ' Y']);
});

test('cursor moves stop at the screen edges', () => {
  assert.deepEqual(drawn('a\x1b[99DX'), ['X']);
  assert.deepEqual(drawn('\x1b[99AX'), ['X']);
  assert.deepEqual(drawn('\x1b[99BX'), ['', '', '', '', 'X']);
  assert.deepEqual(drawn('\x1b[99CX'), [`${' '.repeat(19)}X`]);
  assert.deepEqual(drawn('\x1b[99;99HX'), ['', '', '', '', `${' '.repeat(19)}X`]);
});

test('erase line clears to the end, to the start, or the whole line', () => {
  assert.deepEqual(drawn('abcdef\x1b[3D\x1b[K'), ['abc']);
  assert.deepEqual(drawn('abcdef\x1b[3D\x1b[1K'), ['    ef']);
  assert.deepEqual(drawn('abcdef\x1b[2K'), []);
});

test('erase display clears below, above, or everything including history', () => {
  assert.deepEqual(drawn('one\r\ntwo\r\nthree\x1b[2;2H\x1b[J'), ['one', 't']);
  assert.deepEqual(drawn('one\r\ntwo\r\nthree\x1b[2;2H\x1b[1J'), ['', '  o', 'three']);
  const screen = new Screen(20, 5);
  screen.write('a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng');
  assert.ok(screen.history.length > 0);
  screen.write('\x1b[2J');
  assert.deepEqual(screen.lines(), []);
  assert.equal(screen.history.length, 0);
  screen.write('x\r\ny\r\nz\x1b[3J');
  assert.deepEqual(screen.lines(), []);
});

test('scroll up moves lines into history', () => {
  const screen = new Screen(20, 3);
  screen.write('one\r\ntwo\x1b[2S');
  assert.deepEqual(screen.lines(), ['one', 'two']);
  assert.equal(screen.history.length, 2);
  assert.deepEqual(screen.screen.every(row => row.length === 0), true);
});

test('long output keeps only the newest history lines', () => {
  const screen = new Screen(20, 5, 200);
  for (let index = 0; index < 500; index += 1) screen.write(`line ${index}\r\n`);
  const lines = screen.lines();
  assert.ok(lines.length <= 200);
  assert.equal(lines.at(-1), 'line 499');
  assert.equal(screen.history.length, 200, 'older rows are freed, not just hidden');
  assert.equal(screen.history[0].join(''), 'line 296');
});

test('title and hyperlink codes are skipped, ended by BEL or ESC backslash', () => {
  assert.deepEqual(drawn('\x1b]0;My title\x07after'), ['after']);
  assert.deepEqual(drawn('\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\ end'), ['link end']);
});

test('colour and mode codes leave the text alone', () => {
  assert.deepEqual(drawn('\x1b[1;31mred\x1b[0m \x1b[?25lhidden cursor\x1b[?25h'), ['red hidden cursor']);
  assert.deepEqual(drawn('a\x1b(Bb\x1b)0c\x1b%Gd\x1b#8e\x1b Ff'), ['abcdef'], 'codes with intermediate characters are skipped whole');
  assert.deepEqual(drawn('a\x1b(%5b'), ['ab'], 'several intermediate characters');
  assert.deepEqual(drawn('a\x1b(\x1b[31mb\x1b[0m'), ['ab'], 'a new escape code inside an unfinished one starts over');
  assert.deepEqual(drawn('a\x1b\r\nbc'), ['a', 'c'], 'a line break inside an escape code takes effect; b still ends the code');
  assert.deepEqual(drawn('a\x1b[1\r\nmb'), ['a', 'b'], 'the same inside a CSI code');
  assert.deepEqual(drawn('ab\x1b[1\x18c'), ['abc'], 'CAN cancels a code');
  assert.deepEqual(drawn('ab\x1b(\x1ac'), ['abc'], 'SUB cancels a code');
  assert.deepEqual(drawn('ab\x1b(\x7fBc'), ['abc'], 'DEL inside a code is ignored');
  assert.deepEqual(drawn('a\x1b(界b'), ['a界b'], 'a character beyond ASCII cancels the code and is printed');
  assert.deepEqual(drawn('a\x1b[12界b'), ['a界b'], 'the same inside a CSI code');
  const split = new Screen(20, 5);
  split.write('a\x1b'); split.write('('); split.write('Bb');
  assert.deepEqual(split.lines(), ['ab'], 'a code split across writes');
  assert.deepEqual(drawn('a\x1b7b\x1b8c'), ['abc'], 'other one-character escapes are skipped');
});

test('tab, backspace and delete move the cursor', () => {
  assert.deepEqual(drawn('a\tb'), ['a       b']);
  assert.deepEqual(drawn('abc\b\bX'), ['aXc']);
  assert.deepEqual(drawn('abc\x7fX'), ['abX']);
  assert.deepEqual(drawn('\b\bX'), ['X']);
  assert.deepEqual(drawn('\x00\x01ok'), ['ok'], 'other control characters are ignored');
});

test('text longer than the width wraps', () => {
  assert.deepEqual(drawn('abcdefghijklmnopqrstUVW'), ['abcdefghijklmnopqrst', 'UVW']);
});

test('resizing keeps the newest rows and cuts rows to the new width', () => {
  const screen = new Screen(30, 8);
  screen.write('one\r\ntwo\r\nthree\r\nfour long enough to cut');
  screen.resize(20, 5);
  assert.equal(screen.cols, 20);
  assert.equal(screen.rows, 5);
  assert.deepEqual(screen.lines(), ['one', 'two', 'three', 'four long enough to']);
  assert.equal(screen.history.length, 3, 'rows above the smaller screen move into history');
  screen.resize(20, 9);
  assert.equal(screen.screen.length, 9);
  screen.resize();
  assert.equal(screen.cols, 20);
  const small = new Screen(1, 1);
  assert.equal(small.cols, 20);
  assert.equal(small.rows, 5);
});

test('resizing through a wide character clears the half that no longer fits', () => {
  const screen = new Screen(21, 3);
  screen.write(`${'a'.repeat(19)}界`);
  screen.resize(20, 3);
  assert.deepEqual(screen.lines(), ['a'.repeat(19)]);
});

test('a wide character overwritten through its right half is cleared', () => {
  const screen = new Screen(20, 3);
  screen.write('界\x1b[1GX');
  assert.deepEqual(screen.lines(), ['X']);
  screen.write('\x1b[1G界\x1b[2GY');
  assert.deepEqual(screen.lines(), [' Y']);
});

test('flags made of two regional indicators share one cell pair', () => {
  assert.equal(isRegionalIndicator('🇬'), true);
  assert.equal(isRegionalIndicator('A'), false);
  assert.deepEqual(drawn('🇬🇧!'), ['🇬🇧!']);
  assert.deepEqual(drawn('🇬🇧🇫🇷'), ['🇬🇧🇫🇷']);
});

test('an emoji variation selector widens the character before it', () => {
  assert.deepEqual(drawn('❤️X'), ['❤️X']);
  const screen = new Screen(20, 3);
  screen.write('❤️X');
  assert.equal(screen.x, 3);
  const edge = new Screen(20, 3);
  edge.write(`${'a'.repeat(19)}❤️`);
  assert.deepEqual(edge.lines(), ['a'.repeat(19), '❤️'], 'at the last column it wraps to the next line');
  assert.deepEqual(drawn('́start'), ['start'], 'a combining mark with nothing before it is dropped');
});

test('wcwidth counts control, format and modifier characters as zero', () => {
  assert.equal(wcwidth(''), 0);
  assert.equal(wcwidth('\x07'), 0);
  assert.equal(wcwidth('\x85'), 0);
  assert.equal(wcwidth('️'), 0);
  assert.equal(wcwidth('\u{e0100}'), 0);
  assert.equal(wcwidth('\u{1f3fb}'), 0);
  assert.equal(wcwidth('ᄀ'), 2);
  assert.equal(wcwidth('\u{20000}'), 2);
});
