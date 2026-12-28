import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import headless from '@xterm/headless';
import { KEYS, keyBytes, freezeExe, sanitizeChildEnv, PtySession } from '../src/session.mjs';

const Terminal = headless.Terminal || headless.default?.Terminal || headless;
const FIXTURE = fileURLToPath(new URL('./fixture-tui.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeTerm(cols = 80, rows = 24) {
  return new Terminal({ cols, rows, allowProposedApi: true, scrollback: 2000 });
}

function writeTerm(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

test('keyBytes: named keys and modifiers', () => {
  assert.equal(keyBytes('Enter'), '\r');
  assert.equal(keyBytes('Escape'), '\x1b');
  assert.equal(keyBytes('Tab'), '\t');
  assert.equal(keyBytes('Backspace'), '\x7f');
  assert.equal(keyBytes('Space'), ' ');
  assert.equal(keyBytes('Up'), '\x1b[A');
  assert.equal(keyBytes('Down'), '\x1b[B');
  assert.equal(keyBytes('Right'), '\x1b[C');
  assert.equal(keyBytes('Left'), '\x1b[D');
  assert.equal(keyBytes('Home'), '\x1b[H');
  assert.equal(keyBytes('End'), '\x1b[F');
  assert.equal(keyBytes('PgUp'), '\x1b[5~');
  assert.equal(keyBytes('PgDn'), '\x1b[6~');
  assert.equal(keyBytes('Delete'), '\x1b[3~');
  assert.equal(keyBytes('Ctrl+C'), '\x03');
  assert.equal(keyBytes('ctrl+c'), '\x03');
  assert.equal(keyBytes('Ctrl+A'), '\x01');
  assert.equal(keyBytes('Ctrl+D'), '\x04');
  assert.equal(keyBytes('Alt+x'), '\x1bx');
  assert.equal(keyBytes('alt+X'), '\x1bX');
  assert.equal(keyBytes('F1'), '\x1bOP');
  assert.equal(keyBytes('F12'), '\x1b[24~');
  assert.equal(keyBytes('Ctrl+Up'), '\x1b[1;5A');
  assert.equal(keyBytes('Ctrl+Shift+Left'), '\x1b[1;6D');
  assert.equal(keyBytes('Shift+Tab'), '\x1b[Z');
  assert.equal(keyBytes('Alt+Down'), '\x1b[1;3B');
  assert.equal(keyBytes('Ctrl+Alt+C'), '\x1b\x03');
  assert.equal(keyBytes('Ctrl+Space'), '\x00');
  assert.equal(keyBytes('Ctrl+Alt+Space'), '\x1b\x00');
  assert.equal(keyBytes('Shift+a'), 'A');
  assert.equal(keyBytes('PageDown'), '\x1b[6~');
  assert.equal(keyBytes('Ctrl+NotAKey'), null);
  assert.equal(keyBytes(''), null);
  assert.equal(keyBytes(null), null);
  assert.equal(keyBytes(undefined), null);
  assert.equal(keyBytes(42), null);
  assert.equal(keyBytes('toString'), null);
  assert.equal(KEYS.Enter, '\r');
});

test('freezeExe: options, env, fallback', () => {
  assert.equal(freezeExe({ freezePath: '/custom/freeze' }), '/custom/freeze');
  const prev = process.env.FREEZE_EXE;
  try {
    process.env.FREEZE_EXE = '/env/freeze';
    assert.equal(freezeExe(), '/env/freeze');
    assert.equal(freezeExe({ freezePath: '/opt/freeze' }), '/opt/freeze');
  } finally {
    if (prev === undefined) delete process.env.FREEZE_EXE; else process.env.FREEZE_EXE = prev;
  }
  assert.equal(typeof freezeExe(), 'string');
});

test('sanitizeChildEnv: NO_COLOR stripped, dumb/unset TERM upgraded, COLORTERM defaulted', () => {
  const hostile = { NO_COLOR: '1', TERM: 'dumb', KEEP: 'yes' };
  const out = sanitizeChildEnv(hostile);
  assert.equal('NO_COLOR' in out, false);
  assert.equal(out.TERM, 'xterm-256color');
  assert.equal(out.COLORTERM, 'truecolor');
  assert.equal(out.KEEP, 'yes');
  assert.deepEqual(hostile, { NO_COLOR: '1', TERM: 'dumb', KEEP: 'yes' }, 'source not mutated');

  const unset = sanitizeChildEnv({});
  assert.equal(unset.TERM, 'xterm-256color');
  assert.equal(unset.COLORTERM, 'truecolor');

  const explicit = sanitizeChildEnv({ TERM: 'screen-256color', COLORTERM: '24bit' });
  assert.equal(explicit.TERM, 'screen-256color', 'explicit TERM untouched');
  assert.equal(explicit.COLORTERM, '24bit', 'explicit COLORTERM untouched');
});

test('screenText: trims trailing blank lines, reports cursor and size', async () => {
  const session = new PtySession({ defaultCols: 90, defaultRows: 30 });
  assert.deepEqual(session.screenText(), {
    text: '', cursor: null, cols: 0, rows: 0, alive: false, exitCode: null,
  });
  const term = makeTerm(90, 30);
  session.term = term;
  await writeTerm(term, 'hello\r\nworld\r\n\r\n  \r\n');
  const s = session.screenText();
  assert.equal(s.text, 'hello\nworld');
  assert.equal(s.cols, 90);
  assert.equal(s.rows, 30);
  assert.equal(typeof s.cursor.x, 'number');
  assert.equal(typeof s.cursor.y, 'number');
  assert.equal(s.alive, false);
  assert.equal(s.exitCode, null);
  assert.deepEqual(session.read(), { ok: true, ...s });
  assert.equal(session.status().running, false);
});

test('bufferToAnsi: sequential SGR output, no cursor addressing', async () => {
  const session = new PtySession();
  assert.throws(() => session.bufferToAnsi(), /no terminal/);
  await assert.rejects(() => session.screenshotTo('unused.png'), /no terminal/);
  const term = makeTerm(40, 6);
  session.term = term;
  await writeTerm(term, '\x1b[31mRED\x1b[0m plain\x1b[1;4m bold\x1b[0m');
  const ansi = session.bufferToAnsi();
  assert.ok(ansi.includes('RED'), 'keeps RED text');
  assert.ok(ansi.includes('plain'), 'keeps plain text');
  assert.ok(ansi.includes('bold'), 'keeps bold text');
  assert.match(ansi, /\x1b\[[0-9;]*m/, 'contains SGR codes');
  assert.match(ansi, /\x1b\[1;4;[0-9;]*m/, 'contains bold+underline SGR');
  assert.doesNotMatch(ansi, /\x1b\[\d+;\d+[Hf]/, 'no cursor addressing');
  assert.ok(ansi.endsWith('\x1b[0m\n'), 'ends each line with reset');
});

test('bufferToAnsi: truecolor, palette and default colours survive', async () => {
  const session = new PtySession();
  const term = makeTerm(40, 4);
  session.term = term;
  await writeTerm(
    term,
    '\x1b[38;2;53;201;184mhi\x1b[48;5;200mX\x1b[0m plain ' +
    '\x1b[38;5;196;48;2;10;20;30mY\x1b[0m',
  );
  const ansi = session.bufferToAnsi();
  assert.ok(ansi.includes('38;2;53;201;184'), `missing RGB fg in ${JSON.stringify(ansi)}`);
  assert.ok(ansi.includes('48;5;200'), `missing palette bg in ${JSON.stringify(ansi)}`);
  assert.ok(ansi.includes('38;5;196'), `missing palette fg in ${JSON.stringify(ansi)}`);
  assert.ok(ansi.includes('48;2;10;20;30'), `missing RGB bg in ${JSON.stringify(ansi)}`);
  assert.ok(ansi.includes('\x1b[39;49m plain'), `plain cells not default 39/49 in ${JSON.stringify(ansi)}`);
  assert.ok(ansi.includes('hi'), 'keeps text');
});

test('screenshotTo: missing freeze reports install hint', async () => {
  const session = new PtySession();
  const term = makeTerm(20, 4);
  session.term = term;
  await writeTerm(term, 'hi');
  const missing = fileURLToPath(new URL('./does-not-exist-freeze.exe', import.meta.url));
  session.freezePath = missing;
  await assert.rejects(() => session.screenshotTo(missing + '.png'), (e) => {
    assert.match(e.message, /freeze/);
    assert.match(e.message, /go install github\.com\/charmbracelet\/freeze@latest/);
    return true;
  });
  // A bare name that does not exist on PATH fails via spawn ENOENT or non-zero exit.
  const savedPath = process.env.PATH;
  const savedFreeze = process.env.FREEZE_EXE;
  process.env.PATH = '';
  process.env.FREEZE_EXE = 'definitely-not-a-real-freeze-binary';
  try {
    await assert.rejects(() => session.screenshotTo(missing + '.png'), (e) => {
      assert.match(e.message, /freeze/);
      assert.match(e.message, /go install github\.com\/charmbracelet\/freeze@latest/);
      return true;
    });
  } finally {
    process.env.PATH = savedPath;
    if (savedFreeze === undefined) delete process.env.FREEZE_EXE; else process.env.FREEZE_EXE = savedFreeze;
  }
});

test('screenshotTo: end-to-end PNG through freeze, skipped when freeze is absent', async (t) => {
  const session = new PtySession();
  const term = makeTerm(20, 2);
  session.term = term;
  await writeTerm(term, '\x1b[38;2;53;201;184;48;5;200mX\x1b[0m');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tui-driver-test-'));
  try {
    let out;
    try {
      out = await session.screenshotTo(path.join(dir, 'shot.png'));
    } catch (e) {
      if (/freeze not found/.test(e.message)) {
        t.skip(`freeze is not installed: ${e.message}`);
        return;
      }
      throw e;
    }
    assert.equal(out.png, path.join(dir, 'shot.png'));
    assert.ok(out.bytes > 0);
    const head = fs.readFileSync(out.png).subarray(0, 8);
    assert.deepEqual([...head], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wait: stable resolves after the screen stops changing', async () => {
  const session = new PtySession();
  const term = makeTerm(60, 10);
  session.term = term;
  await writeTerm(term, 'some output\r\n');
  const r = await session.wait({ stableMs: 200, timeoutMs: 3000 });
  assert.equal(r.ok, true);
  assert.equal(r.stable, true);
  assert.equal(r.found, false);
  assert.equal(r.timedOut, false);
  assert.ok(r.waitedMs >= 200, `waitedMs=${r.waitedMs}`);
  assert.equal(r.text, 'some output');
});

test('wait: regex and literal text matches (including updates during wait)', async () => {
  const session = new PtySession();
  const term = makeTerm(60, 10);
  session.term = term;
  await writeTerm(term, 'status: ready 42');
  const a = await session.wait({ regex: 'ready \\d+', timeoutMs: 2000 });
  assert.equal(a.found, true);
  assert.equal(a.stable, false);
  assert.equal(a.timedOut, false);
  const b = await session.wait({ text: 'status: ready', timeoutMs: 2000 });
  assert.equal(b.found, true);
  assert.equal(b.timedOut, false);

  const p = session.wait({ regex: 'DONE', timeoutMs: 3000 });
  await sleep(250);
  await writeTerm(term, '\r\nDONE');
  const c = await p;
  assert.equal(c.found, true);
  assert.ok(c.text.includes('DONE'));
});

test('wait: timeout reports timedOut and waitedMs', async () => {
  const session = new PtySession();
  const term = makeTerm(40, 6);
  session.term = term;
  await writeTerm(term, 'nothing to see');
  const r = await session.wait({ regex: 'never-matches', timeoutMs: 450 });
  assert.equal(r.found, false);
  assert.equal(r.stable, false);
  assert.equal(r.timedOut, true);
  assert.ok(r.waitedMs >= 450, `waitedMs=${r.waitedMs}`);
  assert.equal(r.text, 'nothing to see');
});

test('wait: abort resolves promptly; pre-aborted resolves immediately', async () => {
  const session = new PtySession();
  const term = makeTerm(40, 6);
  session.term = term;
  await writeTerm(term, 'static screen');

  const ac = new AbortController();
  const t0 = Date.now();
  const p = session.wait({ regex: 'never', timeoutMs: 30000, signal: ac.signal });
  setTimeout(() => ac.abort(), 150);
  const r = await p;
  const elapsed = Date.now() - t0;
  assert.equal(r.ok, true);
  assert.equal(r.aborted, true);
  assert.equal(r.found, false);
  assert.equal(r.stable, false);
  assert.equal(r.timedOut, false);
  assert.equal(r.text, 'static screen');
  assert.ok(typeof r.waitedMs === 'number');
  assert.ok(elapsed < 2000, `elapsed=${elapsed}`);

  const pre = new AbortController();
  pre.abort();
  const t1 = Date.now();
  const r2 = await session.wait({ regex: 'never', timeoutMs: 30000, signal: pre.signal });
  assert.equal(r2.aborted, true);
  assert.equal(r2.found, false);
  assert.equal(r2.timedOut, false);
  assert.ok(Date.now() - t1 < 200);
  assert.equal(r2.text, 'static screen');
});

test('wait: validation and not-running errors', async () => {
  const session = new PtySession();
  session.term = makeTerm(20, 4);
  await assert.rejects(() => session.wait({}), /exactly one/);
  await assert.rejects(() => session.wait({ regex: 'a', text: 'b' }), /exactly one/);
  await assert.rejects(() => session.wait({ stableMs: 100, regex: 'a' }), /exactly one/);
  await assert.rejects(() => session.wait({ stableMs: 100, regex: 'a', text: 'b' }), /exactly one/);
  await assert.rejects(() => session.wait({ regex: '(' }), SyntaxError);
  await assert.rejects(() => session.wait({ stableMs: 0 }), /stableMs/);

  const idle = new PtySession();
  assert.throws(() => idle.type('x'), /not running/);
  assert.throws(() => idle.key('Enter'), /not running/);
  assert.throws(() => idle.resize(80, 24), /not running/);
  assert.equal(idle.status().running, false);
  assert.deepEqual(idle.stop(), { ok: true, stopped: true });
  assert.deepEqual(idle.dispose(), { ok: true, stopped: true });
});

test('snapshot: viewport only, scrollback counted, modes reported', async () => {
  const session = new PtySession();
  const term = makeTerm(20, 3);
  session.term = term;
  await writeTerm(term, '\x1b[?2004hl1\r\nl2\r\nl3\r\nl4\r\nl5');
  const snap = session.snapshot();
  assert.equal(snap.ok, true);
  assert.equal(snap.text, 'l3\nl4\nl5');
  assert.equal(snap.cols, 20);
  assert.equal(snap.rows, 3);
  assert.equal(snap.scrollbackLength, 2);
  assert.equal(snap.modes.bracketedPaste, true);
  assert.equal(session.read().text.includes('l1'), true, 'plain read still includes scrollback');
  assert.equal(session.read({ viewportOnly: true }).text, 'l3\nl4\nl5');
  const runs = session.cellRuns();
  assert.equal(runs.lines.length, 3);
  assert.equal(runs.lines[0][0].text.startsWith('l3'), true);
});

test('bufferToAnsi: viewportOnly limits lines and cursor drawn inverse', async () => {
  const session = new PtySession();
  const term = makeTerm(10, 2);
  session.term = term;
  await writeTerm(term, '\x1b[31mAB\r\nold1\r\nold2');
  const ansi = session.bufferToAnsi({ viewportOnly: true, includeCursor: true });
  assert.equal(ansi.split('\n').length, 3, 'two viewport lines plus trailing empty');
  assert.match(ansi, /7;39;49/, 'cursor cell carries inverse SGR');
  assert.equal(ansi.includes('old2'), true, 'last viewport line kept');
  assert.equal(ansi.includes('AB'), false, 'scrolled-off first line excluded');
});

test('paste: bracketed wrapping only when the app enabled it; mouse SGR encoding', async () => {
  const session = new PtySession();
  const term = makeTerm(40, 6);
  session.term = term;
  let written = '';
  session.proc = { write: (s) => { written += s; } };
  session.exited = null;
  assert.deepEqual(session.paste('plain'), { ok: true, pasted: 5, bracketed: false });
  assert.equal(written, 'plain');
  await writeTerm(term, '\x1b[?2004h');
  written = '';
  const r = session.paste('a\x1b[201~b');
  assert.equal(r.bracketed, true);
  assert.equal(written, '\x1b[200~ab\x1b[201~');
  written = '';
  // Reconstructed-terminator bypass: fragments join into a terminator after
  // one removal pass; stripping must run to a fixpoint.
  session.paste('\x1b[20\x1b[201~1~');
  assert.equal(written, '\x1b[200~\x1b[201~');
  written = '';
  session.mouse({ x: 2, y: 3, button: 'left', action: 'click' });
  assert.equal(written, '\x1b[<0;3;4M\x1b[<3;3;4m');
  written = '';
  session.mouse({ x: 0, y: 0, action: 'wheel-down' });
  assert.equal(written, '\x1b[<65;1;1M');
  assert.throws(() => session.mouse({ x: -1, y: 0 }), /non-negative/);
  assert.throws(() => session.mouse({ x: 0, y: 0, button: 'side' }), /unknown mouse button/);
  assert.throws(() => session.mouse({ x: 0, y: 0, action: 'hover' }), /unknown mouse action/);
});

test('integration: fixture through PtySession + node-pty', async () => {
  const session = new PtySession();
  try {
    const started = session.start({ exe: process.execPath, args: [FIXTURE], cols: 100, rows: 30 });
    assert.equal(started.ok, true);
    assert.equal(started.cols, 100);
    assert.equal(started.rows, 30);
    assert.equal(typeof started.pid, 'number');
    assert.throws(() => session.start({ exe: process.execPath, args: [FIXTURE] }), /already running/);

    const banner = await session.wait({ regex: 'FIXTURE BANNER', timeoutMs: 8000 });
    assert.equal(banner.found, true, `screen:\n${banner.text}`);
    assert.equal(banner.alive, true);
    assert.equal(session.status().running, true);

    const typed = session.type('hello fixture');
    assert.deepEqual(typed, { ok: true, typed: 13 });
    const echo = await session.wait({ text: 'hello fixture', timeoutMs: 8000 });
    assert.equal(echo.found, true, `screen:\n${echo.text}`);

    assert.deepEqual(session.key('Enter'), { ok: true, keys: ['Enter'] });
    const got = await session.wait({ regex: 'got: hello fixture', timeoutMs: 8000 });
    assert.equal(got.found, true, `screen:\n${got.text}`);

    assert.deepEqual(session.key(['Up']), { ok: true, keys: ['Up'] });
    const up = await session.wait({ text: '[key:Up]', timeoutMs: 8000 });
    assert.equal(up.found, true, `screen:\n${up.text}`);

    assert.throws(() => session.key('NotAKey'), /unknown key: NotAKey/);
    assert.throws(() => session.resize(0, 24), /positive integers/);
    assert.throws(() => session.resize(80.5, 24), /positive integers/);

    const resized = session.resize(80, 24);
    assert.deepEqual(resized, { ok: true, cols: 80, rows: 24 });
    await session.wait({ stableMs: 150, timeoutMs: 3000 });
    const st = session.status();
    assert.equal(st.ok, true);
    assert.equal(st.running, true);
    assert.equal(st.cols, 80);
    assert.equal(st.rows, 24);
    assert.equal(session.read().cols, 80);

    assert.deepEqual(session.key('Ctrl+C'), { ok: true, keys: ['Ctrl+C'] });
    const bye = await session.wait({ text: 'bye', timeoutMs: 8000 });
    assert.equal(bye.found, true, `screen:\n${bye.text}`);

    const deadline = Date.now() + 8000;
    let dead = session.status();
    while (dead.running && Date.now() < deadline) {
      await sleep(50);
      dead = session.status();
    }
    assert.equal(dead.running, false, 'fixture exited');
    assert.equal(dead.alive, false);
    assert.equal(dead.exitCode, 0, `exitCode=${dead.exitCode} screen:\n${dead.text}`);
    const stopped = session.stop();
    assert.deepEqual(stopped, { ok: true, stopped: true });
  } finally {
    session.dispose();
  }
});
