# Driving a terminal UI with the tui tools

## Purpose

Use the `tui_*` tools to test, demo, inspect, or screenshot a real terminal UI (TUI) running under a PTY, instead of driving it by hand or asking the user to. One session at a time.

| Tool | Use |
| --- | --- |
| `tui_start` | Launch a real program under a PTY (`exe`, `args`, `cwd`, `envNames`, `cols`, `rows`). |
| `tui_type` | Type literal text, exactly as given, with no Enter. |
| `tui_key` | Send named/special keys (`["Enter"]`, `["Escape"]`, `["Ctrl+C"]`). |
| `tui_read` | Read the rendered screen as text, plus cursor `{x, y}`. |
| `tui_wait` | Wait for `stableMs`, `regex`, or `text`, with `timeoutMs`. |
| `tui_screenshot` | Render the screen to a PNG via freeze. |
| `tui_resize` | Resize the PTY and emulator. |
| `tui_status` | Is something running? Plus the current screen. |
| `tui_stop` | Kill the running program. |

## Hard rules

- **Done-signal = `tui_wait` with `stableMs`**: e.g. `stableMs: 2000` after a prompt, `stableMs: 800` after a keystroke.

- Never regex-wait for text you typed into your own prompt: it matches the echoed input instantly.

- A `stableMs` wait also resolves when the child exits. Check `alive` / `exitCode` afterwards.

- **`tui_read` is the source of truth for text.** It returns the rendered screen including the cursor position `{x, y}`.

- Screenshots draw no cursor block and colours are flattened through freeze, while layout, wrapping, and truncation stay faithful.

- **Always `tui_stop` when done**, even after a Ctrl+C quit or an error. Never leave a started program unattended.

- **`tui_start` launches a real program.** Use a throwaway/test `cwd` for anything stateful.

- The child inherits the server environment. Never pass API keys or secrets as tool arguments; `envNames` takes env var *names* only, never values.

- Use bypass/permission-relaxed modes only in disposable directories.

- If `tui_start` permission is denied, report it; do not route around the denial.

## Standard tour recipe

1. `tui_status` — confirm nothing is already running.
2. `tui_start` with `exe`, `args`, `cwd` (defaults: `cols: 120`, `rows: 40`). Note the `pid`.
3. `tui_wait` with `stableMs: 2000`; raise `timeoutMs` (e.g. `30000`) for slow starts.
4. `tui_read` + `tui_screenshot` — capture the opening screen.
5. `tui_type` a draft **without** Enter.
6. `tui_wait` with `stableMs: 800`.
7. `tui_read` + `tui_screenshot` — the composer shows the draft; the cursor position tells you where typing lands.
8. `tui_key` with `["Enter"]`.
9. `tui_wait` with `stableMs: 3000` and a generous `timeoutMs` (e.g. `90000` for a model reply).
10. `tui_read` + `tui_screenshot` — the reply/conversation.
11. Modal: with the composer **empty**, type the app's help key shown in its status bar (often `?`; in benett `?` opens help and Escape closes it).
12. `tui_wait` with `stableMs: 800` (or 2000 if the modal animates), then `tui_read` + `tui_screenshot` the modal.
13. Navigate with `tui_key` (`Up`/`Down`/`PgUp`/`PgDn`/`Tab`).
14. Send `Escape` to close, then `tui_read` to verify it closed.
15. Optionally `tui_resize` narrow and wide (e.g. 80x24, then 140x40), re-reading each time.
16. Quit with `tui_key` `["Ctrl+C"]` when the app supports it.
17. `tui_wait` with `stableMs: 500`.
18. `tui_status` — expect `alive: false` and an `exitCode`.
19. `tui_stop` — always, to clean up.

## Reading results

- Successful calls return `{ok: true, ...}`:

- `tui_read` gives screen text, `cursor: {x, y}`, `cols`, `rows`, `alive`, `exitCode`.

- `tui_wait` gives `found` / `stable` / `timedOut` / `waitedMs` plus the screen.

- `tui_screenshot` gives `{png, bytes}`; `tui_start` gives `pid`.

- Cursor coordinates are 0-based cell coordinates.

- A `wait` that resolves because the child exited reports `timedOut: true` — check `alive` / `exitCode` before assuming success.

- Unknown-key errors name the offending key. Valid keys: `Enter`, `Escape`, `Tab`, `Backspace`, `Space`, `Up`, `Down`, `Left`, `Right`, `Home`, `End`, `PgUp`, `PgDn`, `Delete`, `Ctrl+<letter>`, `Alt+<letter>`.

- "already running" → call `tui_status`, then `tui_stop`, before starting another program.

- "not running" → `tui_start` first.

## Screenshots

- PNGs are rendered by freeze from sequential ANSI rebuilt from the emulated buffer.

- If `path` is omitted, the file lands under the OS temp directory in `opencode-tui-driver/`.

- Missing freeze errors only `tui_screenshot` (install: `go install github.com/charmbracelet/freeze@latest`); all text tools keep working.

- Never judge colours or the cursor from the PNG alone — use `tui_read`.

## Failure handling

- Spinner or modal blocking you? Read the screen first; press `Escape` or answer the prompt. Do not type blindly into an unexpected state.

- A hung app: send `["Ctrl+C"]`, then `tui_stop`.

- In your report, state exactly which screens/states were toured and give evidence from both text and screenshots.

- Also say what was **not** looked at (colours, cursor pixels, other modals).
