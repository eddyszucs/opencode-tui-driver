import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createViewerServer, createViewerLifecycle } from '../src/viewer.mjs';

function rawStatus(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
}

function stubSession(state) {
  return {
    snapshot: () => ({
      ok: true, text: state.text, cursor: { x: 5, y: 0 }, cols: 20, rows: 3,
      alive: true, exitCode: null, bufferType: 'normal', scrollbackLength: 0,
      seq: state.seq, modes: { bracketedPaste: false },
    }),
    cellRuns: () => ({
      lines: [[{ x: 0, w: 5, text: state.text, fg: '#ff0000', bg: null, attrs: 0 }]],
      cursor: { x: 5, y: 0 }, cols: 20, rows: 3,
    }),
    type: (t) => { state.typed += t; state.text += t; state.seq++; return { ok: true, typed: t.length }; },
    paste: (t) => { state.pasted += t; return { ok: true, pasted: t.length, bracketed: false }; },
    key: (k) => { state.keys.push(k); return { ok: true, keys: Array.isArray(k) ? k : [k] }; },
  };
}

test('viewer: token required, snapshot served, input reaches the session', async () => {
  const state = { text: 'hello', typed: '', pasted: '', keys: [], seq: 1 };
  const viewer = createViewerServer(stubSession(state));
  const { url, port } = await viewer.listen(0);
  assert.equal(port > 0, true);
  const base = `http://127.0.0.1:${port}`;
  try {
    const noToken = await fetch(`${base}/api/snapshot`);
    assert.equal(noToken.status, 401);
    const snapRes = await fetch(`${base}/api/snapshot?t=${viewer.token}`);
    assert.equal(snapRes.status, 200);
    const snap = await snapRes.json();
    assert.equal(snap.text, 'hello');
    assert.equal(snap.lines[0][0].fg, '#ff0000');

    const page = await (await fetch(url)).text();
    assert.match(page, /<canvas/);
    assert.equal(page.includes('hello'), false, 'page shell carries no session state; it streams');

    const typed = await fetch(`${base}/api/input?t=${viewer.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'X' }),
    });
    assert.equal(typed.status, 200);
    assert.equal(state.typed, 'X');

    const keyed = await fetch(`${base}/api/input?t=${viewer.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'Enter' }),
    });
    assert.equal(keyed.status, 200);
    assert.deepEqual(state.keys, ['Enter']);

    const bad = await fetch(`${base}/api/input?t=${viewer.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(bad.status, 400);

    // Oversized body is rejected with 413 (and the response is deliverable).
    const big = await fetch(`${base}/api/input?t=${viewer.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(70000) }),
    });
    assert.equal(big.status, 413);

    // Rebinding-style Host header is rejected even with a valid token.
    assert.equal(await rawStatus(port, `/api/snapshot?t=${viewer.token}`, { Host: 'evil.example' }), 403);
    assert.equal(await rawStatus(port, `/api/snapshot?t=${viewer.token}`, { Origin: 'https://evil.example' }), 403);

    // SSE: first event arrives promptly, and a later state change produces
    // a second event (guards against the stream freezing after frame one).
    const events = await fetch(`${base}/events?t=${viewer.token}`);
    assert.equal(events.status, 200);
    const reader = events.body.getReader();
    const dec = new TextDecoder();
    let chunk = dec.decode((await reader.read()).value);
    assert.match(chunk, /^data: /);
    assert.match(chunk, /helloX/);
    await fetch(`${base}/api/input?t=${viewer.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paste: 'Y' }),
    });
    await fetch(`${base}/api/input?t=${viewer.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Y' }),
    });
    const deadline = Date.now() + 3000;
    while (!chunk.includes('helloXY') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      chunk += dec.decode(value);
    }
    assert.match(chunk, /helloXY/, 'second SSE frame after state change');
    assert.equal(state.pasted, 'Y');
    await reader.cancel();
  } finally {
    await viewer.close();
  }
  assert.equal(url.startsWith('http://127.0.0.1:'), true);
});

test('viewer lifecycle: concurrent starts share one server; stop closes it', async () => {
  const state = { text: 'life', typed: '', pasted: '', keys: [], seq: 1 };
  const lifecycle = createViewerLifecycle(stubSession(state));
  const [a, b] = await Promise.all([lifecycle.start(0), lifecycle.start(0)]);
  assert.equal(a.url, b.url, 'both callers get the same server');
  assert.deepEqual([a.started, b.started].sort(), [false, true]);
  assert.deepEqual(lifecycle.status().running, true);
  assert.deepEqual(lifecycle.status().pending, false);
  const again = await lifecycle.start(0);
  assert.equal(again.started, false);
  assert.equal(again.url, a.url);
  await lifecycle.stop();
  assert.deepEqual(lifecycle.status(), { running: false, pending: false, url: null, port: null });
});

test('viewer lifecycle: failed bind leaves no stale viewer and next start recovers', async () => {
  const state = { text: 'x', typed: '', pasted: '', keys: [], seq: 1 };
  const session = stubSession(state);
  const occupant = createViewerServer(session);
  const { port } = await occupant.listen(0);
  const lifecycle = createViewerLifecycle(session);
  try {
    await assert.rejects(() => lifecycle.start(port), (e) => {
      assert.match(e.message, /EADDRINUSE/);
      return true;
    });
    assert.deepEqual(lifecycle.status(), { running: false, pending: false, url: null, port: null });
    const info = await lifecycle.start(0);
    assert.equal(info.started, true);
    assert.equal(lifecycle.status().running, true);
  } finally {
    await lifecycle.stop().catch(() => {});
    await occupant.close();
  }
  // Invalid port is rejected without touching state (fresh lifecycle).
  const fresh = createViewerLifecycle(session);
  await assert.rejects(() => fresh.start(70000), /port must be an integer 0-65535/);
  assert.equal(fresh.status().running, false);
});
