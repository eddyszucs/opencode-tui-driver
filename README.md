# opencode-tui-driver

## What it is

A standalone OpenCode V2 plugin (server part only) that lets an OpenCode
agent drive any terminal UI:

- starts a real interactive program under a PTY (`node-pty` — ConPTY on
  Windows, the same calls on Linux and macOS) and mirrors its output into a
  headless terminal (`@xterm/headless`) so the *rendered screen* can be
  read back as text;
- types literal text and sends named keys;
- reports the cursor position, terminal size, liveness and exit code of
  the program;
- optionally renders the current screen to a PNG screenshot through
  [freeze](https://github.com/charmbracelet/freeze).

It is generic — it knows nothing about any particular application. All
tools live in one namespace, `tui`, so they appear as `tui_start`,
`tui_read`, and so on. Results are JSON: `{ "ok": true, ... }` on success,
`{ "ok": false, "error": "..." }` on failure.

The plugin is a plain local package (TypeScript/ESM, no build step):
`src/index.ts` registers the tools and `src/session.mjs` holds
`PtySession`, the PTY + emulator core. The session runs in-process inside
the OpenCode server; there is no daemon and no network listener.

## Install and load

OpenCode V2 loads TypeScript/JavaScript directly, so nothing needs to be
built. Add one of the forms below to the project's `opencode.jsonc`
(comments and trailing commas are allowed).

**Package form** (by package name):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-tui-driver"]
}
```

**Local path form** (a checkout or copied folder):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./plugins/opencode-tui-driver"]
}
```

**Local path form with options** (object form):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./plugins/opencode-tui-driver",
      "options": {
        "freezePath": "freeze",
        "defaultCols": 120,
        "defaultRows": 40
      }
    }
  ]
}
```

Notes:

- In the examples, `./plugins/opencode-tui-driver` is a placeholder for
  wherever the driver folder sits relative to the folder holding
  `opencode.jsonc` (absolute paths work too).
- **Auto-load:** a copy placed at
  `.opencode/plugins/opencode-tui-driver/` inside a project loads
  automatically, with no `plugins` entry.
- **Dependencies:** a local checkout (or copied folder) needs
  `npm install` run once in the driver folder, so `node-pty`,
  `@xterm/headless` and `@opencode/plugin` resolve at load time.
- **Cleanup:** removing or reloading the plugin runs its cleanup, which
  stops a PTY that is still alive.

## Tools

| Tool | Input | Behaviour |
|---|---|---|
| `tui_start` | `exe` (required), `args?`, `cwd?`, `cols?` = 120, `rows?` = 40, `envNames?` | Spawns `exe` under a PTY and mirrors it into a fresh emulator. `args` defaults to `[]`; `cwd` defaults to the OpenCode project directory (`ctx.location.directory`). `cols`/`rows` default to the plugin's `defaultCols`/`defaultRows` (120/40 unless configured). Permission `tui.start` (resources `[exe, cwd]`) is checked before spawning. Errors if a program is already running. `envNames` is an optional list of environment variable *names* to copy from the server's environment. |
| `tui_type` | `text` | Types `text` literally, character for character. No Enter is appended. |
| `tui_key` | `keys: string[]` | Sends named keys: `Enter`, `Escape`, `Tab`, `Backspace`, `Space`, `Up`, `Down`, `Left`, `Right`, `Home`, `End`, `PgUp`, `PgDn`, `Delete`, plus `Ctrl+<letter>` and `Alt+<letter>` (letter case-insensitive). An unknown key is an error naming that key, and nothing is sent. |
| `tui_read` | — | Returns the rendered screen: `{ ok, text, cursor: { x, y }, cols, rows, alive, exitCode }`. Trailing blank lines are trimmed from `text`. |
| `tui_wait` | exactly one of `stableMs`, `regex`, `text`; `timeoutMs?` = 15000 | Polls the screen every 100 ms until the condition holds, the screen has been unchanged for `stableMs`, the timeout expires, the child exits, or the tool call is cancelled (`context.signal`). Returns `{ ok, found, stable, timedOut, waitedMs, text, cursor, cols, rows, alive, exitCode }`; a cancelled wait returns promptly with `aborted: true`. |
| `tui_screenshot` | `path?` | Renders the current screen to a PNG through freeze. The default path is a file inside `os.tmpdir()/opencode-tui-driver/`. Returns `{ ok, png, bytes }`, or `{ ok: false, error }` when freeze is missing or fails. See "Screenshots and freeze". |
| `tui_resize` | `cols`, `rows` | Resizes both the PTY and the emulator. Both must be positive integers. |
| `tui_status` | — | Returns `{ ok, running, text, cursor, cols, rows, alive, exitCode }`. Works even when nothing has been started yet. |
| `tui_stop` | — | Kills the child process. Safe to call when nothing is running. |

`tui_type`, `tui_key` and `tui_resize` return `{ ok: false, error }` when
no program is running.

### `tui_start` environment

There is **no `env` parameter**. The child inherits the OpenCode server
process's environment as-is. If a variable has to be explicitly carried
over, pass its *name* in `envNames` — values are never accepted as tool
arguments and must never be put there.

## Built-in skill

The plugin registers a built-in skill, **`tui-driver`**, with the full
driving workflow: the standard tour recipe (start → wait stable → read →
type → submit → wait → modal → resize → quit → stop), the wait
discipline, how to interpret screens vs screenshots, failure handling,
and the always-stop rule. OpenCode advertises the skill by its
description, so the model invokes it on TUI tasks — or attach it
explicitly with `@tui-driver` — instead of re-deriving tool usage from
the tool descriptions alone (which still carry the one-line rules). No
extra configuration or files to copy; the skill body ships in
`src/skill.md` and is registered at plugin setup.

## Usage rules

- **Wait with `stableMs`, not with your own prompt.** After typing a
  prompt, call `tui_wait` with `stableMs` (for example `2000`) as the
  done-signal: it resolves once the screen text has been unchanged for
  that long. Do **not** wait with `regex` or `text` for something that
  was part of the text you just typed — the echo on the input line matches
  it instantly.
- **Text shows the cursor; screenshots do not.** `tui_read` text (and the
  `text` returned by `tui_wait`) is the rendered screen, and the result's
  `cursor` field gives the cursor position. A screenshot shows the same
  cells but never draws a cursor block.
- **Always `tui_stop`.** `tui_start` launches a real interactive program.
  Stop it when you are done, and never leave it running unattended. If
  the program already exited from inside (for example via `Ctrl+c`),
  calling `tui_stop` afterwards is harmless.
- **One TUI at a time (v1).** Each plugin instance owns a single session;
  `tui_start` fails while another program is running. Stop the current
  one before starting the next.
- **No secrets in tool arguments.** See "`tui_start` environment" above.

## Screenshots and freeze

`tui_screenshot` is the only tool that needs freeze; every text tool works
fully without it. freeze is optional equipment, resolved in this order:

1. `options.freezePath` from the plugin options;
2. the `FREEZE_EXE` environment variable;
3. the `freeze` executable (`freeze.exe` on Windows) under `$GOPATH/bin`,
   when `GOPATH` is set and that file exists;
4. `freeze` on `PATH`.

If freeze cannot be found or exits non-zero, `tui_screenshot` returns
`{ ok: false, error }` naming the executable it tried and how to install
it. Install with:

```bash
go install github.com/charmbracelet/freeze@latest
```

That places the binary in `GOPATH/bin`, which step 3 finds automatically.

How the image is produced:

- The screen is rebuilt from the emulator's buffer cells as **sequential**
  ANSI (foreground/background colour, bold, dim, italic, underline,
  inverse). Absolute cursor addressing is deliberately not used — freeze
  rejects it.
- That ANSI is written to freeze's **stdin**; freeze runs as
  `freeze -l ansi -o <out.png>` with no input file argument.
- `--theme` is never passed: `--theme base16` opens an interactive picker
  and hangs forever. The freeze child also has a hard 20 s kill timeout,
  so a hung renderer can never wedge the session.

What the PNG is and is not: colours (truecolor and 256-colour palette),
layout, wrapping and truncation match the screen cells, and there is no
cursor block. For exact text, cursor position or exit status, use
`tui_read`.

## Plugin options

Options are read from `ctx.options` and passed with the object form shown
under "Install and load".

| Option | Default | Meaning |
|---|---|---|
| `freezePath` | auto-detected (see above) | Path to, or name of, the freeze executable. |
| `defaultCols` | `120` | Width used by `tui_start` when `cols` is omitted. |
| `defaultRows` | `40` | Height used by `tui_start` when `rows` is omitted. |

All options are optional: a plain string entry, or an object entry with no
`options` key, works with the defaults above.

## Limitations and follow-ups

- **OpenCode V2 only.** Written against `Plugin.define({ id, async setup(ctx) })`
  from `@opencode/plugin`. There is no V1 `server()` shim yet; adding one
  is a follow-up.
- **One session per plugin instance.** Keying sessions by a `name`
  parameter, to drive several TUIs at once, is a follow-up.
- **Windows kill helper.** On Windows, node-pty's kill path tries to run a
  helper (`conpty_console_list_agent.js`) through `process.execPath`, which
  inside the OpenCode server is the OpenCode CLI binary; the helper fails
  harmlessly (a CLI usage error shows up in the server log) and the ConPTY
  child is still terminated asynchronously. Deterministic tree-kill is a
  follow-up.
- **Screenshots need freeze.** freeze is installed separately; without it
  only the screenshot tool is unavailable. Screenshots preserve cell
  colours and layout through freeze.
- **Local package.** This is a local package/folder; the examples above
  make no assumption about where it is hosted.

## Development

```bash
npm install
npm test
```

`npm test` runs the `node:test` unit tests in `test/` against
`src/session.mjs` and the small interactive fixture `test/fixture-tui.mjs`;
the tests use no network access.
