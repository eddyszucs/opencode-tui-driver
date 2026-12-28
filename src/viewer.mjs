// Human viewer: a loopback-only web page that mirrors the PtySession the
// agent is driving, rendered from the emulator's cell buffer (the same
// source as tui_read/tui_snapshot), so what the human sees is exactly what
// the agent sees. Read-mostly: clicking the terminal and typing takes over
// the PTY, which is how a human answers a password prompt and hands back.
// A writable PTY endpoint is remote code execution, so: bind 127.0.0.1
// only, require a per-start random token, and reject non-loopback
// Host/Origin headers. The terminal grid is fixed at the session size -
// the agent owns resize (tui_resize); viewers never refit it.
import http from 'node:http';
import crypto from 'node:crypto';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const MAX_BODY = 64 * 1024;
const MAX_CLIENTS = 20;

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>tui-driver viewer</title>
<style>
  body { margin:0; background:#1e1e1e; color:#ddd; font:13px system-ui,sans-serif; }
  header { padding:8px 12px; display:flex; gap:16px; align-items:baseline; flex-wrap:wrap; }
  header b { font-size:14px; }
  #hint { color:#9a9a9a; }
  #wrap { padding:0 12px 12px; outline:none; cursor:text; }
  #wrap:focus canvas { outline:1px solid #569cd6; }
  canvas { background:#111; }
</style></head><body>
<header><b>tui-driver viewer</b><span id="status">connecting...</span>
<span id="hint">click the terminal, then type to take over; Esc/Tab/arrows/Ctrl chords are sent as keys; paste works too. Close the tab or stop the viewer to end.</span></header>
<div id="wrap" tabindex="0"><canvas id="cv"></canvas></div>
<script>
(function () {
  var TOKEN = '__TOKEN__';
  var statusEl = document.getElementById('status');
  var wrap = document.getElementById('wrap');
  var cv = document.getElementById('cv');
  wrap.addEventListener('click', function () { wrap.focus(); });
  var FONT = '14px Consolas, "Cascadia Mono", "Cascadia Code", monospace';
  var LINE_H = 19;
  var snap = null;
  function cellW() {
    var c = cv.getContext('2d'); c.font = FONT;
    return c.measureText('M').width || 8.4;
  }
  function draw() {
    if (!snap) return;
    var cw = cellW(), W = snap.cols * cw, H = snap.rows * LINE_H;
    var dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
    var c = cv.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#111111'; c.fillRect(0, 0, W, H);
    c.font = FONT; c.textBaseline = 'top';
    for (var r = 0; r < snap.lines.length; r++) {
      var runs = snap.lines[r];
      for (var i = 0; i < runs.length; i++) {
        var run = runs[i], x = run.x * cw, y = r * LINE_H;
        var fg = run.fg || '#dddddd', bg = run.bg || '#111111';
        if (run.attrs & 16) { var t = fg; fg = bg; bg = t; }
        c.fillStyle = bg; c.fillRect(x, y, run.w * cw, LINE_H);
        var style = '';
        if (run.attrs & 1) style += 'bold ';
        if (run.attrs & 4) style += 'italic ';
        c.font = style + FONT;
        c.fillStyle = fg;
        if (run.attrs & 2) c.globalAlpha = 0.55;
        c.fillText(run.text, x, y + 2);
        c.globalAlpha = 1;
        if (run.attrs & 8) c.fillRect(x, y + LINE_H - 2, run.w * cw, 1);
        if (run.attrs & 32) c.fillRect(x, y + LINE_H / 2, run.w * cw, 1);
      }
    }
    if (snap.alive && snap.cursor) {
      var cx = snap.cursor.x * cw, cy = snap.cursor.y * LINE_H;
      c.strokeStyle = '#ffffff'; c.lineWidth = 1;
      c.strokeRect(cx + 0.5, cy + 0.5, cw - 1, LINE_H - 1);
    }
    statusEl.textContent = snap.alive ? ('live - ' + snap.cols + 'x' + snap.rows) : 'program exited';
  }
  function send(payload) {
    return fetch('/api/input?t=' + TOKEN, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  }
  var es = new EventSource('/events?t=' + TOKEN);
  es.onmessage = function (ev) { snap = JSON.parse(ev.data); draw(); };
  es.onerror = function () { statusEl.textContent = 'reconnecting...'; };
  var KEYMAP = { Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Home: 'Home', End: 'End', PageUp: 'PgUp', PageDown: 'PgDn', ' ': 'Space' };
  for (var f = 1; f <= 12; f++) KEYMAP['F' + f] = 'F' + f;
  wrap.addEventListener('keydown', function (e) {
    // Ctrl+V paste gesture: read the clipboard ourselves; preventDefault
    // on a plain Ctrl+V keydown would otherwise suppress the paste event.
    if (e.ctrlKey && (e.key === 'v' || e.key === 'V')) {
      // Without the Clipboard API, leave the default alone so the paste
      // event can still deliver the text.
      if (navigator.clipboard && navigator.clipboard.readText) {
        e.preventDefault();
        navigator.clipboard.readText().then(function (t) { if (t) send({ paste: t }); }).catch(function () {});
      }
      return;
    }
    var name = null;
    if (e.ctrlKey && e.altKey && e.key.length === 1) {
      // AltGr on many layouts arrives as Ctrl+Alt: the character is text.
      e.preventDefault(); send({ text: e.key }); return;
    }
    if (e.ctrlKey && e.key.length === 1) name = 'Ctrl+' + e.key.toUpperCase();
    else if (e.altKey && e.key.length === 1 && !e.metaKey) name = 'Alt+' + e.key;
    else if (KEYMAP[e.key]) {
      name = KEYMAP[e.key];
      if (e.shiftKey && e.key === 'Tab') name = 'Shift+Tab';
      else {
        var pre = '';
        if (e.ctrlKey) pre += 'Ctrl+';
        if (e.altKey) pre += 'Alt+';
        if (e.shiftKey && e.key !== 'Tab' && e.key !== ' ') pre += 'Shift+';
        name = pre + name;
      }
    }
    if (name) { e.preventDefault(); send({ key: name }); return; }
    if (e.key === 'Enter') { e.preventDefault(); send({ key: 'Enter' }); return; }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) { e.preventDefault(); send({ text: e.key }); }
  });
  wrap.addEventListener('paste', function (e) {
    var text = (e.clipboardData || window.clipboardData).getData('text');
    if (text) { e.preventDefault(); send({ paste: text }); }
  });
  fetch('/api/snapshot?t=' + TOKEN).then(function (r) { return r.json(); }).then(function (s) { snap = s; draw(); }).catch(function () {});
  wrap.focus();
})();
</script></body></html>`;

function tokenEquals(a, b) {
  const ba = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

function hostOf(header) {
  if (!header) return null;
  const h = String(header);
  if (h.startsWith('[')) { const end = h.indexOf(']'); return end >= 0 ? h.slice(0, end + 1) : h; }
  return h.split(':')[0];
}

export function createViewerServer(session, { token = crypto.randomBytes(24).toString('hex') } = {}) {
  const clients = new Set();
  let server = null;
  let port = null;

  const snapshotPayload = () => ({ ok: true, ...session.snapshot(), ...session.cellRuns() });

  function guard(req, res, url) {
    const host = hostOf(req.headers.host);
    if (!host || !LOOPBACK_HOSTS.has(host.toLowerCase())) { res.writeHead(403).end('forbidden host'); return false; }
    const origin = req.headers.origin;
    if (origin) {
      let oh = null;
      try { oh = hostOf(new URL(origin).host); } catch { oh = null; }
      if (!oh || !LOOPBACK_HOSTS.has(oh.toLowerCase())) { res.writeHead(403).end('forbidden origin'); return false; }
    }
    if (!tokenEquals(url.searchParams.get('t'), token)) { res.writeHead(401).end('bad token'); return false; }
    return true;
  }

  function json(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(body);
  }

  async function handleInput(req, res) {
    // Consume (discard) an oversized body to the end before answering:
    // destroying the request mid-stream would abort the 413 response.
    const chunks = [];
    let size = 0, tooLarge = false;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) { tooLarge = true; chunks.length = 0; continue; }
      if (!tooLarge) chunks.push(chunk);
    }
    if (tooLarge) { json(res, 413, { ok: false, error: 'body too large' }); return; }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
    catch { json(res, 400, { ok: false, error: 'invalid JSON' }); return; }
    try {
      const out = [];
      if (typeof body.text === 'string') out.push(session.type(body.text));
      if (typeof body.paste === 'string') out.push(session.paste(body.paste));
      if (body.key != null) out.push(session.key(body.key));
      if (!out.length) { json(res, 400, { ok: false, error: 'expected text or key' }); return; }
      json(res, 200, { ok: true, results: out });
    } catch (e) {
      json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  function handleEvents(req, res) {
    if (clients.size >= MAX_CLIENTS) { res.writeHead(503).end('too many viewers'); return; }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    let lastWave = null;
    const iv = setInterval(send, 100);
    const client = { res, iv };
    function cleanup() { clearInterval(iv); clients.delete(client); }
    function send() {
      try {
        const p = snapshotPayload();
        const wave = [p.seq, p.text, p.alive, p.cols, p.rows].join('|');
        if (wave === lastWave) return;
        lastWave = wave;
        if (res.writableLength > 1 << 20) { cleanup(); res.end(); return; }
        res.write(`data: ${JSON.stringify(p)}\n\n`);
      } catch { cleanup(); try { res.end(); } catch {} }
    }
    clients.add(client);
    send();
    // res 'close' fires when the socket ends; req 'close' fires as soon as
    // the (unconsumed) GET request completes and must not be used here.
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { res.writeHead(400).end('bad url'); return; }
    if (!guard(req, res, url)) return;
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        .end(PAGE.replace('__TOKEN__', token));
    } else if (req.method === 'GET' && url.pathname === '/api/snapshot') {
      json(res, 200, snapshotPayload());
    } else if (req.method === 'GET' && url.pathname === '/events') {
      handleEvents(req, res);
    } else if (req.method === 'POST' && url.pathname === '/api/input') {
      handleInput(req, res).catch((e) => { try { json(res, 500, { ok: false, error: String(e) }); } catch {} });
    } else {
      res.writeHead(404).end('not found');
    }
  });

  let listenPromise = null;
  return {
    token,
    get port() { return port; },
    get url() { return port ? `http://127.0.0.1:${port}/?t=${token}` : null; },
    listen(requestedPort = 0) {
      listenPromise = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(requestedPort, '127.0.0.1', () => {
          server.removeListener('error', reject);
          // A post-listen server error must not crash the host process.
          server.on('error', () => {});
          port = server.address().port;
          resolve({ port, url: `http://127.0.0.1:${port}/?t=${token}` });
        });
      });
      return listenPromise;
    },
    async close() {
      for (const c of clients) { clearInterval(c.iv); try { c.res.end(); } catch {} }
      clients.clear();
      // If close races a pending listen, wait for it so the bind cannot
      // land after cleanup resolved.
      if (listenPromise) { try { await listenPromise; } catch {} listenPromise = null; }
      port = null;
      if (!server.listening) return;
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

// Serializes viewer start/stop so overlapping calls cannot bind two
// servers and orphan one past stop/cleanup: concurrent starts share the
// single in-flight listen, stop waits for a pending start then closes.
export function createViewerLifecycle(session) {
  let viewer = null;
  let pending = null;
  return {
    async start(requestedPort = 0) {
      if (viewer) return { url: viewer.url, port: viewer.port, started: false };
      if (pending) {
        const info = await pending;
        return { ...info, started: false };
      }
      if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
        throw new Error(`port must be an integer 0-65535, got: ${requestedPort}`);
      }
      const candidate = createViewerServer(session);
      let p;
      p = candidate.listen(requestedPort)
        .then((info) => {
          if (pending === p) viewer = candidate;
          return { url: info.url, port: info.port, started: true };
        })
        .catch(async (e) => {
          await candidate.close().catch(() => {});
          throw e;
        })
        .finally(() => { if (pending === p) pending = null; });
      pending = p;
      return await p;
    },
    async stop() {
      if (pending) { try { await pending; } catch {} }
      const current = viewer;
      viewer = null;
      if (current) await current.close();
    },
    status() {
      return {
        running: !!viewer, pending: !!pending,
        url: viewer?.url ?? null, port: viewer?.port ?? null,
      };
    },
  };
}
