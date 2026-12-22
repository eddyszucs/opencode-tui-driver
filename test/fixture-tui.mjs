// Tiny interactive TUI fixture: banner, prompt, line echo, Enter, arrows,
// Escape, Ctrl+C to quit. Run under a PTY (PtySession tests).
let line = '';
let pending = '';
let escTimer = null;

const PROMPT = 'fixture> ';
const write = (s) => process.stdout.write(s);

const NAMED = {
  '\x1b[A': 'Up', '\x1b[B': 'Down', '\x1b[C': 'Right', '\x1b[D': 'Left',
  '\x1bOA': 'Up', '\x1bOB': 'Down', '\x1bOC': 'Right', '\x1bOD': 'Left',
  '\x1b[H': 'Home', '\x1b[F': 'End',
  '\x1b[3~': 'Delete', '\x1b[5~': 'PgUp', '\x1b[6~': 'PgDn',
};

function showKey(name) {
  write(`[key:${name}]\r\n${PROMPT}${line}`);
}

function quit() {
  try { process.stdin.setRawMode?.(false); } catch {}
  process.stdout.write('\r\nbye\r\n', () => process.exit(0));
}

function handleChar(ch) {
  const code = ch.charCodeAt(0);
  if (code === 0x03) { quit(); return; }
  if (ch === '\r' || ch === '\n') {
    write(`\r\ngot: ${line}\r\n${PROMPT}`);
    line = '';
    return;
  }
  if (code === 0x7f || code === 0x08) {
    if (line.length > 0) { line = line.slice(0, -1); write('\b \b'); }
    return;
  }
  if (code < 0x20) return; // ignore other control bytes
  line += ch;
  write(ch);
}

function feed(chunk) {
  pending += chunk;
  let i = 0;
  while (i < pending.length) {
    const ch = pending[i];
    if (ch !== '\x1b') { handleChar(ch); i += 1; continue; }
    if (i + 1 >= pending.length) break; // lone ESC so far
    const kind = pending[i + 1];
    if (kind === '[') {
      let j = i + 2;
      while (j < pending.length && !(pending.charCodeAt(j) >= 0x40 && pending.charCodeAt(j) <= 0x7e)) j++;
      if (j >= pending.length) break; // incomplete CSI
      const seq = pending.slice(i, j + 1);
      if (NAMED[seq]) showKey(NAMED[seq]);
      i = j + 1;
      continue;
    }
    if (kind === 'O') {
      if (i + 2 >= pending.length) break; // incomplete SS3
      const seq = pending.slice(i, i + 3);
      if (NAMED[seq]) showKey(NAMED[seq]);
      i += 3;
      continue;
    }
    // ESC followed by a non-sequence byte: report Escape, then process the byte.
    showKey('Escape');
    i += 1;
  }
  pending = pending.slice(i);
  if (escTimer) { clearTimeout(escTimer); escTimer = null; }
  if (pending === '\x1b') {
    escTimer = setTimeout(() => {
      escTimer = null;
      if (pending === '\x1b') { pending = ''; showKey('Escape'); }
    }, 30);
  }
}

try { process.stdin.setRawMode?.(true); } catch {}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => feed(String(chunk)));
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => {});
process.stdin.resume();
process.on('SIGINT', () => quit());
process.on('SIGTERM', () => quit());

write(`FIXTURE BANNER\r\n${PROMPT}`);
