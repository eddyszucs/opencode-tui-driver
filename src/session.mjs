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
  Delete: '\x1b[3~', Insert: '\x1b[2~',
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS',
  F5: '\x1b[15~', F6: '\x1b[17~', F7: '\x1b[18~', F8: '\x1b[19~',
  F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
};

// Canonical (lowercase) name -> plain byte sequence, plus aliases agents use.
const KEY_LOOKUP = new Map(Object.entries(KEYS).map(([k, v]) => [k.toLowerCase(), v]));
KEY_LOOKUP.set('esc', KEYS.Escape);
KEY_LOOKUP.set('pageup', KEYS.PgUp);
KEY_LOOKUP.set('pagedown', KEYS.PgDn);
KEY_LOOKUP.set('del', KEYS.Delete);
KEY_LOOKUP.set('return', KEYS.Enter);
KEY_LOOKUP.set('bksp', KEYS.Backspace);

// Special keys encodable with xterm modifier parameters (CSI 1;{mod}{final}
// for cursor keys, CSI {code};{mod}~ for tilde keys, CSI 1;{mod}P..S for F1-F4).
const MOD_FINALS = { up: 'A', down: 'B', right: 'C', left: 'D', home: 'H', end: 'F' };
const MOD_TILDE = { insert: 2, delete: 3, pgup: 5, pageup: 5, pgdn: 6, pagedown: 6, f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24 };
const MOD_FROW = { f1: 'P', f2: 'Q', f3: 'R', f4: 'S' };
const CTRL_BYTES = { '@': 0, '[': 27, '\\': 28, ']': 29, '^': 30, _: 31, ' ': 0, '?': 127 };

export function keyBytes(name) {
  if (typeof name !== 'string' || name === '') return null;
  if (Object.hasOwn(KEYS, name)) return KEYS[name];
  const parts = name.split('+');
  const keyRaw = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1).map((p) => p.toLowerCase()));
  if (mods.size !== parts.length - 1) return null;
  for (const m of mods) if (!['ctrl', 'alt', 'shift', 'meta'].includes(m)) return null;
  if (keyRaw === '') return null;
  const hasCtrl = mods.has('ctrl'), hasAlt = mods.has('alt') || mods.has('meta'), hasShift = mods.has('shift');
  const modParam = 1 + (hasShift ? 1 : 0) + (mods.has('alt') ? 2 : 0) + (hasCtrl ? 4 : 0) + (mods.has('meta') ? 8 : 0);

  // Single character: Ctrl applies the control byte, Alt/Meta prefix ESC.
  // Shift alone is not encoded: the character itself carries it (Shift+a
  // uppercases, Shift+1 is '!'), which a bare character name cannot express.
  if (keyRaw.length === 1) {
    let ch = keyRaw;
    if (hasShift && !hasCtrl && !hasAlt && ch >= 'a' && ch <= 'z') ch = ch.toUpperCase();
    if (hasCtrl) {
      const up = ch.toUpperCase();
      if (up >= 'A' && up <= 'Z') ch = String.fromCharCode(up.charCodeAt(0) - 64);
      else if (Object.hasOwn(CTRL_BYTES, ch)) ch = String.fromCharCode(CTRL_BYTES[ch]);
      else return null;
    }
    if (hasAlt) ch = '\x1b' + ch;
    return ch;
  }

  const key = keyRaw.toLowerCase();
  if (!KEY_LOOKUP.has(key)) return null;
  if (mods.size === 0) return KEY_LOOKUP.get(key);
  // Shift+Tab is backtab in every xterm dialect.
  if (key === 'tab') return hasShift && mods.size === 1 ? '\x1b[Z' : '\t';
  if (key === 'space') return (hasAlt ? '\x1b' : '') + (hasCtrl ? '\x00' : ' ');
  if (key === 'enter' || key === 'escape' || key === 'backspace') {
    return KEY_LOOKUP.get(key);
  }
  let seq = null;
  if (Object.hasOwn(MOD_FINALS, key)) seq = `\x1b[1;${modParam}${MOD_FINALS[key]}`;
  else if (Object.hasOwn(MOD_TILDE, key)) seq = `\x1b[${MOD_TILDE[key]};${modParam}~`;
  else if (Object.hasOwn(MOD_FROW, key)) seq = `\x1b[1;${modParam}${MOD_FROW[key]}`;
  if (seq === null) return null;
  return seq;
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

// xterm palette index -> CSS colour (viewer/screenshot rendering only).
const PALETTE16 = [
  '#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
  '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff',
];
export function paletteToCss(n) {
  if (n < 16) return PALETTE16[n];
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
  const c = n - 16, levels = [0, 95, 135, 175, 215, 255];
  return `rgb(${levels[Math.floor(c / 36)]},${levels[Math.floor(c / 6) % 6]},${levels[c % 6]})`;
}

function cellColorCss(cell, isFg) {
  const rgb = isFg ? cell.isFgRGB() : cell.isBgRGB();
  const pal = isFg ? cell.isFgPalette() : cell.isBgPalette();
  const color = isFg ? cell.getFgColor() : cell.getBgColor();
  if (!Number.isInteger(color) || color < 0) return null;
  if (rgb && color <= 0xffffff) return `#${color.toString(16).padStart(6, '0')}`;
  if (pal && color <= 255) return paletteToCss(color);
  return null;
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
    this.seq = 0; // bumped once emitted PTY bytes are rendered into the buffer
    this.stopping = false; // set by stop() before kill lands (onExit is async)
    this.subscribers = new Set();
  }

  // Observers (e.g. the human viewer) are called with raw PTY chunks as they
  // arrive, and again (no argument) once a chunk has been rendered.
  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  _notify(chunk) {
    for (const fn of this.subscribers) { try { fn(chunk, this.seq); } catch {} }
  }

  _running() {
    return !!this.proc && !this.exited && !this.stopping;
  }

  _lineRange(viewportOnly = false) {
    const buf = this.term.buffer.active;
    if (!viewportOnly) return { start: 0, count: buf.length, buf };
    const start = Math.min(buf.viewportY ?? buf.baseY ?? 0, Math.max(0, buf.length - this.term.rows));
    return { start, count: Math.min(this.term.rows, buf.length - start), buf };
  }

  screenText({ viewportOnly = false } = {}) {
    if (!this.term) {
      return {
        text: '', cursor: null, cols: 0, rows: 0,
        alive: this._running(),
        exitCode: this.exited ? this.exited.exitCode : null,
      };
    }
    const { start, count, buf } = this._lineRange(viewportOnly);
    const lines = [];
    for (let i = start; i < start + count; i++) {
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

  // One structured read of what a human would see right now: the viewport
  // (not scrollback), cursor, terminal modes, and a change sequence number.
  snapshot() {
    const base = this.screenText({ viewportOnly: true });
    if (!this.term) return { ok: true, ...base, bufferType: null, scrollbackLength: 0, seq: this.seq, modes: null };
    const buf = this.term.buffer.active;
    const modes = this.term.modes || {};
    return {
      ok: true, ...base,
      bufferType: buf.type || null,
      scrollbackLength: Math.max(0, buf.length - this.term.rows),
      seq: this.seq,
      modes: {
        bracketedPaste: !!modes.bracketedPasteMode,
        applicationCursorKeys: !!modes.applicationCursorKeysMode,
        mouseTracking: modes.mouseTrackingMode || 'none',
        synchronizedOutput: !!modes.synchronizedOutputMode,
      },
    };
  }

  // Viewport as style runs for the human viewer: per line, contiguous cells
  // sharing a style merged into {x, text, fg, bg, attrs}. fg/bg are CSS
  // colours or null (terminal default); attrs bits: 1 bold, 2 dim, 4 italic,
  // 8 underline, 16 inverse, 32 strikethrough.
  cellRuns() {
    if (!this.term) return { lines: [], cursor: null, cols: 0, rows: 0 };
    const { start, count, buf } = this._lineRange(true);
    const lines = [];
    for (let r = 0; r < count; r++) {
      const line = buf.getLine(start + r);
      const runs = [];
      if (line) {
        let cur = null, curKey = null;
        for (let x = 0; x < this.term.cols; x++) {
          const cell = line.getCell(x);
          if (!cell || cell.getWidth() === 0) continue; // second half of a wide char
          let attrs = 0;
          if (cell.isBold()) attrs |= 1;
          if (cell.isDim()) attrs |= 2;
          if (cell.isItalic()) attrs |= 4;
          if (cell.isUnderline()) attrs |= 8;
          if (cell.isInverse()) attrs |= 16;
          if (typeof cell.isStrikethrough === 'function' && cell.isStrikethrough()) attrs |= 32;
          const fg = cellColorCss(cell, true), bg = cellColorCss(cell, false);
          const key = `${attrs}|${fg}|${bg}`;
          const text = cell.getChars() || ' ';
          if (cur && key === curKey && cur.x + cur.w === x) { cur.text += text; cur.w += cell.getWidth(); }
          else { cur = { x, w: cell.getWidth(), text, fg, bg, attrs }; runs.push(cur); curKey = key; }
        }
        while (runs.length && runs[runs.length - 1].attrs === 0 && runs[runs.length - 1].fg === null
          && runs[runs.length - 1].bg === null && runs[runs.length - 1].text.trim() === '') runs.pop();
      }
      lines.push(runs);
    }
    return {
      lines,
      cursor: { x: buf.cursorX, y: buf.cursorY },
      cols: this.term.cols, rows: this.term.rows,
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
    try { this.term?.dispose?.(); } catch {}
    this.term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 2000 });
    this.exited = null;
    this.stopping = false;
    this.lastDataAt = 0;
    this.seq = 0;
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
    // The emulator answers terminal queries (DA, cursor position, colours)
    // on its onData. This session is the single owner of those replies:
    // forward them to the child exactly once, regardless of how many
    // viewers or snapshots exist. Every handler is bound to this proc/term
    // pair and ignores late events after stop/restart replaced them.
    const proc = this.proc;
    if (typeof term.onData === 'function') {
      term.onData((d) => {
        if (this.proc !== proc || this.term !== term || !this._running()) return;
        try { proc.write(d); } catch {}
      });
    }
    proc.onData((d) => {
      if (this.proc !== proc) return;
      this.lastDataAt = Date.now();
      this._notify(d);
      term.write(d, () => {
        if (this.proc !== proc || this.term !== term) return;
        this.seq++; this._notify();
      });
    });
    proc.onExit((e) => {
      if (this.proc !== proc) return;
      this.exited = e; this.stopping = false; this.seq++; this._notify();
    });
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

  // Paste text as a human paste would: wrapped in bracketed-paste markers
  // iff the application enabled that mode (any embedded terminator removed).
  paste(text) {
    if (!this._running()) throw new Error('not running');
    if (typeof text !== 'string') throw new Error('text must be a string');
    const bracketed = !!(this.term?.modes?.bracketedPasteMode);
    // Strip to a fixpoint: a single pass can reassemble the terminator
    // from fragments separated by a removed match.
    let body = text;
    if (bracketed) {
      let prev;
      do { prev = body; body = body.replace(/\x1b\[201~/g, ''); } while (body !== prev);
    }
    this.proc.write(bracketed ? `\x1b[200~${body}\x1b[201~` : body);
    return { ok: true, pasted: text.length, bracketed };
  }

  // SGR mouse event at 0-based cell coordinates (same space as cursor).
  // Only delivered apps with mouse tracking enabled act on it.
  mouse({ x, y, button = 'left', action = 'click' } = {}) {
    if (!this._running()) throw new Error('not running');
    if (!Number.isInteger(x) || x < 0 || !Number.isInteger(y) || y < 0) {
      throw new Error('x and y must be non-negative integers (0-based cells)');
    }
    const buttons = { left: 0, middle: 1, right: 2 };
    let code;
    if (action === 'wheel-up' || action === 'wheel-down') {
      if (button !== 'left' && button !== undefined) throw new Error('wheel actions take no button');
      code = action === 'wheel-up' ? 64 : 65;
    } else {
      if (!Object.hasOwn(buttons, button)) throw new Error(`unknown mouse button: ${button}`);
      code = buttons[button];
    }
    const px = x + 1, py = y + 1;
    let seq = '';
    const press = `\x1b[<${code};${px};${py}M`;
    const release = `\x1b[<${code + 3};${px};${py}m`;
    if (action === 'down' || action === 'wheel-up' || action === 'wheel-down') seq = press;
    else if (action === 'up') seq = release;
    else if (action === 'click') seq = press + release;
    else throw new Error(`unknown mouse action: ${action}`);
    this.proc.write(seq);
    return { ok: true, x, y, button, action };
  }

  resize(cols, rows) {
    if (!this._running()) throw new Error('not running');
    if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
      throw new Error('cols and rows must be positive integers');
    }
    this.proc.resize(cols, rows);
    if (this.term) this.term.resize(cols, rows);
    this.seq++; this._notify();
    return { ok: true, cols, rows };
  }

  read({ viewportOnly = false } = {}) {
    return { ok: true, ...this.screenText({ viewportOnly }) };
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
    const signature = (s) => `${s.text}\u0000${s.cursor ? s.cursor.x + ',' + s.cursor.y : ''}`;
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
        const sig = signature(s);
        if (sig !== lastText) { lastText = sig; lastChange = Date.now(); }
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
  bufferToAnsi({ viewportOnly = false, includeCursor = false } = {}) {
    if (!this.term) throw new Error('no terminal running');
    const { start, count, buf } = this._lineRange(viewportOnly);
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
    const cursorAbs = viewportOnly ? start + buf.cursorY : (buf.baseY ?? 0) + buf.cursorY;
    let out = '';
    for (let r = 0; r < count; r++) {
      const y = start + r;
      const line = buf.getLine(y);
      if (!line) { out += '\n'; continue; }
      let cur = '';
      for (let x = 0; x < this.term.cols; x++) {
        const cell = line.getCell(x);
        if (!cell || cell.getWidth() === 0) continue; // second half of a wide char
        const chars = cell.getChars() || ' ';
        const codes = [];
        if (cell.isBold()) codes.push('1');
        if (cell.isDim()) codes.push('2');
        if (cell.isItalic()) codes.push('3');
        if (cell.isUnderline()) codes.push('4');
        if (cell.isInverse()) codes.push('7');
        // freeze draws no cursor; inverse-video marks the cursor cell instead.
        if (includeCursor && x === buf.cursorX && y === cursorAbs) codes.push('7');
        const fg = colorCode(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor(), 38);
        const bg = colorCode(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor(), 48);
        if (fg) codes.push(fg); else codes.push('39');
        if (bg) codes.push(bg); else codes.push('49');
        const attrs = codes.join(';');
        if (attrs !== cur) { out += `\x1b[${attrs}m`; cur = attrs; }
        out += chars;
      }
      out += '\x1b[0m\n';
    }
    return out;
  }

  async screenshotTo(outPath) {
    if (!this.term) throw new Error('no terminal running');
    if (typeof outPath !== 'string' || !outPath) throw new Error('outPath is required');
    const png = path.resolve(outPath);
    const ansi = this.bufferToAnsi({ viewportOnly: true, includeCursor: true });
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
      // Mark not-running before kill: onExit is async, and emulator query
      // replies parsed in between must not be written to the dying PTY.
      this.stopping = true;
      try { this.proc.kill(); } catch { this.stopping = false; }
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
