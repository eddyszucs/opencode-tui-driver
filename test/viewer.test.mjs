import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createViewerServer } from '../src/viewer.mjs';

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

    // SSE: first event arrives promptly and carries the live text.
    const events = await fetch(`${base}/events?t=${viewer.token}`);
    assert.equal(events.status, 200);
    const reader = events.body.getReader();
    const first = await reader.read();
    const chunk = new TextDecoder().decode(first.value);
    assert.match(chunk, /^data: /);
    assert.match(chunk, /helloX/);
    await reader.cancel();
  } finally {
    await viewer.close();
  }
  assert.equal(url.startsWith('http://127.0.0.1:'), true);
});
