// Session core: a real program held under a PTY (node-pty/ConPTY) mirrored
// into @xterm/headless. Ported from a local CLI/TCP driver; transport-free,
// so the plugin (in-process) or a stdio daemon can drive it directly.
import fs from 'node:fs';
import path from 'node:path';
import { spawn as cpSpawn } from 'node:child_process';
import * as pty from 'node-pty';
import headless from '@xterm/headless';
const Terminal = headless.Terminal || headless.default?.Terminal || headless;

const FREEZE_INSTALL = 'go install github.com/charmbracelet/freeze@latest';
const FREEZE_TIMEOUT_MS = 20000;

export const KEYS = {
  Enter: '\r', Escape: '\x1b', Tab: '\t', Backspace: '\x7f', Space: ' ',
  Up: '\x1b[A', Down: '\x1b[B', Right: '\x1b[C', Left: '\x1b[D',
  Home: '\x1b[H', End: '\x1b[F', PgUp: '\x1b[5~', PgDn: '\x1b[6~',
  Delete: '\x1b[3~',
};

export function keyBytes(name) {
  if (typeof name !== 'string') return null;
  if (Object.hasOwn(KEYS, name)) return KEYS[name];
  const lc = name.toLowerCase();
  if (lc.startsWith('ctrl+')) {
    const c = lc.slice(5);
    if (c.length === 1) return String.fromCharCode(c.toUpperCase().charCodeAt(0) - 64);
  }
  if (lc.startsWith('alt+')) {
    const c = lc.slice(4);
    if (c.length === 1) return '\x1b' + c;
  }
  return null;
}

export function freezeExe(options = {}) {
  if (options.freezePath) return options.freezePath;
  if (process.env.FREEZE_EXE) return process.env.FREEZE_EXE;
  const gp = process.env.GOPATH;
  if (gp) {
    const p = path.join(gp, 'bin', process.platform === 'win32' ? 'freeze.exe' : 'freeze');
    if (fs.existsSync(p)) return p;
  }
  return 'freeze';
}

// The emulated terminal is colour-capable ('xterm-256color' below), so the
// child env must not contradict that: a server env carrying NO_COLOR or
// TERM=dumb makes TUIs under the PTY pick the Ascii colour profile and emit
// no colour at all. Strip NO_COLOR, upgrade an unset/dumb TERM, and default
// COLORTERM to truecolor; leave any explicit TERM/COLORTERM untouched.
export function sanitizeChildEnv(source = process.env) {
  const env = { ...source };
  delete env.NO_COLOR;
  if (!env.TERM || env.TERM === 'dumb') env.TERM = 'xterm-256color';
  if (!env.COLORTERM) env.COLORTERM = 'truecolor';
  return env;
}

export class PtySession {
  constructor(options = {}) {
    this.freezePath = options.freezePath;
    this.defaultCols = options.defaultCols || 120;
    this.defaultRows = options.defaultRows || 40;
    this.term = null;
    this.proc = null;
    this.exited = null;
    this.lastDataAt = 0;
  }

  _running() {
    return !!this.proc && !this.exited;
  }

  screenText() {
    if (!this.term) {
      return {
        text: '', cursor: null, cols: 0, rows: 0,
        alive: this._running(),
        exitCode: this.exited ? this.exited.exitCode : null,
      };
    }
    const buf = this.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      lines.push(line ? line.translateToString(true) : '');
    }
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    return {
      text: lines.join('\n'),
      cursor: { x: buf.cursorX, y: buf.cursorY },
      cols: this.term.cols, rows: this.term.rows,
      alive: this._running(),
      exitCode: this.exited ? this.exited.exitCode : null,
    };
  }

  start({ exe, args = [], cwd, cols, rows, envNames } = {}) {
    if (this.proc && !this.exited) throw new Error('already running; send stop first');
    if (typeof exe !== 'string' || !exe) throw new Error('exe is required');
    cols = cols || this.defaultCols;
    rows = rows || this.defaultRows;
    if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
      throw new Error('cols and rows must be positive integers');
    }
    this.term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 2000 });
    this.exited = null;
    this.lastDataAt = 0;
    // Child inherits the server env. envNames may only name variables to copy
    // from process.env; callers never supply env values.
    const env = { ...process.env };
    for (const n of envNames || []) {
      if (typeof n === 'string' && process.env[n] !== undefined) env[n] = process.env[n];
    }
    const term = this.term;
    this.proc = pty.spawn(exe, args || [], {
      name: 'xterm-256color', cols, rows,
      cwd: cwd || process.cwd(),
      env: sanitizeChildEnv(env),
    });
    this.proc.onData((d) => { this.lastDataAt = Date.now(); term.write(d); });
    this.proc.onExit((e) => { this.exited = e; });
    return { ok: true, pid: this.proc.pid, cols, rows };
  }

  type(text) {
    if (!this._running()) throw new Error('not running');
    const t = text ?? '';
    if (typeof t !== 'string') throw new Error('text must be a string');
    this.proc.write(t);
    return { ok: true, typed: t.length };
  }

  key(keys) {
    if (!this._running()) throw new Error('not running');
    const names = Array.isArray(keys) ? keys : [keys];
    const bytes = [];
    for (const n of names) {
      const b = keyBytes(n);
      if (b === null) throw new Error(`unknown key: ${n}`);
      bytes.push(b);
    }
    for (const b of bytes) this.proc.write(b);
    return { ok: true, keys: names };
  }

  resize(cols, rows) {
    if (!this._running()) throw new Error('not running');
    if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
      throw new Error('cols and rows must be positive integers');
    }
    this.proc.resize(cols, rows);
    if (this.term) this.term.resize(cols, rows);
    return { ok: true, cols, rows };
  }

  read() {
    return { ok: true, ...this.screenText() };
  }

  status() {
    return { ok: true, running: this._running(), ...this.screenText() };
  }

  async wait({ stableMs, regex, text, timeoutMs = 15000, signal } = {}) {
    const modes = [stableMs != null, regex != null, text != null].filter(Boolean).length;
    if (modes !== 1) throw new Error('wait needs exactly one of stableMs, regex, or text');
    const re = regex != null ? new RegExp(regex) : null;
    const needle = text != null ? text : null;
    const stableFor = stableMs != null ? Number(stableMs) : 0;
    if (stableMs != null && !(stableFor > 0)) throw new Error('stableMs must be a positive number');
    if (needle !== null && (typeof needle !== 'string' || needle === '')) throw new Error('text must be a non-empty string');
    const t0 = Date.now();
    let lastText = '', lastChange = Date.now();
    const abortedResult = () => ({
      ok: true, found: false, stable: false, timedOut: false, aborted: true,
      waitedMs: Date.now() - t0, ...this.screenText(),
    });
    if (signal?.aborted) return abortedResult();
    return await new Promise((resolve) => {
      let iv = null;
      const cleanup = () => {
        if (iv) clearInterval(iv);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const finish = (r) => { cleanup(); resolve(r); };
      const onAbort = () => finish(abortedResult());
      iv = setInterval(() => {
        const s = this.screenText();
        if (s.text !== lastText) { lastText = s.text; lastChange = Date.now(); }
        const hit = re ? re.test(s.text) : needle ? s.text.includes(needle) : false;
        const stable = stableFor > 0 && (Date.now() - lastChange >= stableFor);
        if (hit || stable || Date.now() - t0 >= timeoutMs || this.exited) {
          finish({ ok: true, found: hit, stable, timedOut: !(hit || stable), waitedMs: Date.now() - t0, ...s });
        }
      }, 100);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // SerializeAddon output uses absolute cursor moves, which freeze's renderer
  // rejects ("No input"). Build clean sequential ANSI from buffer cells instead.
  bufferToAnsi() {
    if (!this.term) throw new Error('no terminal running');
    const buf = this.term.buffer.active;
    // @xterm/headless v6 returns a bitmask from getFgColorMode()/getBgColorMode()
    // (default 0, palette 16777216/33554432, RGB 50331648), not 0/1/2; ask the
    // cell predicates instead so every real colour is not mistaken for default.
    const colorCode = (isRGB, isPalette, color, base) => {
      if (!Number.isInteger(color) || color < 0) return null;
      if (isRGB) {
        if (color > 0xffffff) return null;
        return `${base};2;${(color >> 16) & 255};${(color >> 8) & 255};${color & 255}`;
      }
      if (isPalette) {
        if (color > 255) return null;
        return `${base};5;${color}`;
      }
      return null; // isFgDefault()/isBgDefault() or unknown mode
    };
    let out = '';
    for (let y = 0; y < buf.length; y++) {
      const line = buf.getLine(y);
      if (!line) { out += '\n'; continue; }
      let cur = '';
      for (let x = 0; x < this.term.cols; x++) {
        const cell = line.getCell(x);
        if (!cell) continue;
        const chars = cell.getChars();
        if (chars === '') continue; // second half of a wide char
        const codes = [];
        if (cell.isBold()) codes.push('1');
        if (cell.isDim()) codes.push('2');
        if (cell.isItalic()) codes.push('3');
        if (cell.isUnderline()) codes.push('4');
        if (cell.isInverse()) codes.push('7');
        const fg = colorCode(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor(), 38);
        const bg = colorCode(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor(), 48);
        if (fg) codes.push(fg); else codes.push('39');
        if (bg) codes.push(bg); else codes.push('49');
        const attrs = codes.join(';');
        if (attrs !== cur) { out += `\x1b[${attrs}m`; cur = attrs; }
        out += chars === '' ? ' ' : chars;
      }
      out += '\x1b[0m\n';
    }
    return out;
  }

  async screenshotTo(outPath) {
    if (!this.term) throw new Error('no terminal running');
    if (typeof outPath !== 'string' || !outPath) throw new Error('outPath is required');
    const png = path.resolve(outPath);
    const ansi = this.bufferToAnsi();
    fs.mkdirSync(path.dirname(png), { recursive: true });
    const exe = freezeExe({ freezePath: this.freezePath });
    if ((exe.includes('/') || exe.includes('\\')) && !fs.existsSync(exe)) {
      throw new Error(`freeze not found at ${exe}; install it with: ${FREEZE_INSTALL}`);
    }
    // freeze renders ANSI from STDIN (its tmux recipe); a file argument fails
    // with "No input". Never pass --theme (interactive picker hangs forever).
    // Hard timeout so a huh-form hang can never wedge the session.
    await new Promise((resolve, reject) => {
      const child = cpSpawn(exe, ['-l', 'ansi', '-o', png], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', timedOut = false;
      const killer = setTimeout(() => { timedOut = true; child.kill(); }, FREEZE_TIMEOUT_MS);
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', (e) => {
        clearTimeout(killer);
        if (e && e.code === 'ENOENT') {
          reject(new Error(`freeze not found (${exe}); install it with: ${FREEZE_INSTALL}`));
        } else {
          reject(new Error(`freeze failed to start (${exe}): ${e.message || e}; install it with: ${FREEZE_INSTALL}`));
        }
      });
      child.on('close', (code) => {
        clearTimeout(killer);
        if (code === 0) return resolve();
        if (timedOut) return reject(new Error(`freeze timed out after ${FREEZE_TIMEOUT_MS}ms (${exe})`));
        const detail = (stdout || stderr).trim() || 'no output';
        reject(new Error(`freeze exit=${code} (${exe}): ${detail}; install it with: ${FREEZE_INSTALL}`));
      });
      child.stdin.on('error', () => {});
      child.stdin.end(ansi);
    });
    let bytes;
    try { bytes = fs.statSync(png).size; }
    catch { throw new Error(`freeze exited 0 but wrote no file at ${png} (${exe})`); }
    return { png, bytes };
  }

  stop() {
    if (this.proc && !this.exited) {
      this.proc.kill();
    } else if (this.proc) {
      // On Windows, node-pty leaves its conout worker thread running when the
      // child exits on its own; terminate it so it cannot keep the host alive.
      try { this.proc._agent?._conoutSocketWorker?._worker?.terminate(); } catch {}
    }
    return { ok: true, stopped: true };
  }

  dispose() {
    return this.stop();
  }
}
