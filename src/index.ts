import os from "node:os"
import path from "node:path"
import { Plugin, Skill } from "@opencode/plugin"
import { PtySession } from "./session.mjs"
import { loadSkill } from "./skill.mjs"

// Standalone OpenCode V2 plugin: drive any terminal UI under a PTY.
// The server part owns one PtySession in-process; setup() returns a cleanup
// that kills the PTY child when the plugin unloads.

const json = (result: unknown) => ({ content: JSON.stringify(result) })
const fail = (e: unknown) => ({
  content: JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }),
})

export default Plugin.define({
  id: "tui-driver",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as {
      freezePath?: string
      defaultCols?: number
      defaultRows?: number
    }
    const session = new PtySession({
      freezePath: options.freezePath,
      defaultCols: options.defaultCols,
      defaultRows: options.defaultRows,
    })

    // Wrap a session call: results keep the driver's { ok, ... } shape and
    // failures become { ok: false, error } instead of throwing at the model.
    const run = async (fn: () => unknown | Promise<unknown>) => {
      try {
        return json(await fn())
      } catch (e) {
        return fail(e)
      }
    }

    // Built-in skill: the full TUI-driving workflow (tour recipe, wait
    // discipline, cleanup), advertised by description so the model invokes
    // it on TUI tasks instead of re-deriving tool usage from descriptions.
    const skill = loadSkill()
    await ctx.skill.transform((editor) => {
      editor.add({
        id: Skill.ID.make(skill.id),
        name: Skill.Name.make(skill.name),
        description: skill.description,
        autoinvoke: true,
        path: Skill.Info.fields.path.make(skill.path),
        content: skill.content,
      })
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "tui",
        description:
          "Drive a real terminal UI under a PTY: start an interactive program, type into it, send keys, read its rendered screen as text, wait for it to settle, screenshot it to PNG, resize it, and stop it. Prefer tui_wait with stableMs (e.g. 2000) as the done-signal after typing a prompt. Do not wait for regex matching text that was in your own typed prompt — it matches the echo instantly. tui_read text is the rendered screen, including cursor position (x, y); screenshots show no cursor block. tui_start launches a real interactive program: always tui_stop it when done, and never leave it running unattended. One TUI session at a time.",
      })

      editor.add({
        name: "start",
        description:
          "Start a real interactive program under a PTY (default 120x40, cwd defaults to the project directory). Launches a real program: always tui_stop it when done, and never leave it running unattended. The child inherits the server process environment; envNames may only name variables to copy from the server env — never pass secret values as arguments. Errors if a program is already running.",
        input: {
          type: "object",
          properties: {
            exe: { type: "string", description: "Executable to run, e.g. an absolute path to a binary or a command on PATH" },
            args: { type: "array", items: { type: "string" }, description: "Arguments for the executable" },
            cwd: { type: "string", description: "Working directory for the program (default: project directory)" },
            cols: { type: "integer", description: "Terminal width (default 120)" },
            rows: { type: "integer", description: "Terminal height (default 40)" },
            envNames: {
              type: "array",
              items: { type: "string" },
              description: "Names of environment variables to copy from the server environment into the child (names only, never secret values)",
            },
          },
          required: ["exe"],
          additionalProperties: false,
        },
        options: { namespace: "tui", codemode: true },
        execute: async (input: any, context: any) => {
          const exe = input.exe
          const cwd = input.cwd ?? ctx.location.directory
          // Permission errors carry the reason for the model; let them propagate.
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: "tui.start",
            resources: [exe, cwd],
          })
          return run(() =>
            session.start({
              exe,
              args: input.args ?? [],
              cwd,
              cols: input.cols ?? options.defaultCols ?? 120,
              rows: input.rows ?? options.defaultRows ?? 40,
              envNames: input.envNames ?? [],
            }),
          )
        },
      })

      editor.add({
        name: "type",
        description:
          "Type literal text into the running program, exactly as given, with no Enter. Use tui_key with Enter to submit a line/prompt.",
        input: {
          type: "object",
          properties: { text: { type: "string", description: "Literal text to type" } },
          required: ["text"],
          additionalProperties: false,
        },
        options: { namespace: "tui", codemode: true },
        execute: async (input: any) => run(() => session.type(input.text)),
      })

      editor.add({
        name: "key",
        description:
          "Send special keys: Enter, Escape, Tab, Backspace, Space, Up, Down, Left, Right, Home, End, PgUp, PgDn, Delete, Ctrl+<letter> (e.g. Ctrl+C to quit), Alt+<letter>. Unknown key names are an error naming the key.",
        input: {
          type: "object",
          properties: {
            keys: {
              type: "array",
              items: { type: "string" },
              description: "Key names, sent in order, e.g. [\"Down\", \"Down\", \"Enter\"]",
            },
          },
          required: ["keys"],
          additionalProperties: false,
        },
        options: { namespace: "tui", codemode: true },
        execute: async (input: any) => run(() => session.key(input.keys)),
      })

      editor.add({
        name: "read",
        description:
          "Read the rendered screen as text, including the cursor position ({x, y}). Screenshots show no cursor block — use this for cursor position. Also returns cols, rows, alive, and exitCode.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "tui", codemode: true },
        execute: async () => run(() => session.read()),
      })

      editor.add({
        name: "wait",
        description:
          "Wait until one condition holds (polls every 100ms, default timeout 15000ms). Exactly one of: stableMs (screen unchanged for that many ms — PREFER this, e.g. stableMs 2000, as the done-signal after typing a prompt), regex (matched against the rendered screen), text (literal substring). Do not wait for regex matching text that was in your own typed prompt — it matches the echo instantly. Returns found/stable/timedOut/waitedMs plus the screen.",
        input: {
          type: "object",
          properties: {
            stableMs: { type: "integer", description: "Resolve once the screen has been unchanged for this many ms" },
            regex: { type: "string", description: "Regular expression matched against the rendered screen text" },
            text: { type: "string", description: "Literal substring matched against the rendered screen text" },
            timeoutMs: { type: "integer", description: "Timeout in ms (default 15000)" },
          },
          required: [],
          additionalProperties: false,
        },
        options: { namespace: "tui", codemode: true },
        execute: async (input: any, context: any) =>
          run(() =>
            session.wait({
              stableMs: input.stableMs,
              regex: input.regex,
              text: input.text,
              timeoutMs: input.timeoutMs ?? 15000,
              signal: context.signal,
            }),
          ),
      })

      editor.add({
        name: "screenshot",
        description:
          "Screenshot the rendered screen to a PNG via freeze (sequential ANSI rebuilt from the emulated buffer, fed on stdin). Layout/wrapping/truncation are faithful but colours are flattened and no cursor block is drawn — use tui_read for cursor position. Freeze is optional equipment: if it is missing this returns an error saying how to install it (go install github.com/charmbracelet/freeze@latest); text reading works fully without it. Default path is under the OS temp dir (opencode-tui-driver/). Returns { png, bytes }.",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "Output PNG path (default: a timestamped file under os.tmpdir()/opencode-tui-driver/)" },
          },
          required: [],
          additionalProperties: false,
        },
        options: { namespace: "tui", codemode: true },
        execute: async (input: any) =>
          run(async () => {
            const out =
              input.path ??
              path.join(
                os.tmpdir(),
                "opencode-tui-driver",
                `screenshot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`,
              )
            const r = await session.screenshotTo(out)
            return { ok: true, png: r.png, bytes: r.bytes }
          }),
      })

      editor.add({
        name: "resize",
        description: "Resize the terminal (both the PTY and the emulator), e.g. to check narrow and wide layouts.",
        input: {
          type: "object",
          properties: {
            cols: { type: "integer", description: "Terminal width" },
            rows: { type: "integer", description: "Terminal height" },
          },
          required: ["cols", "rows"],
          additionalProperties: false,
        },
        options: { namespace: "tui", codemode: true },
        execute: async (input: any) => run(() => session.resize(input.cols, input.rows)),
      })

      editor.add({
        name: "status",
        description: "Report whether a program is running, plus the current rendered screen (same screen payload as tui_read).",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "tui", codemode: true },
        execute: async () => run(() => session.status()),
      })

      editor.add({
        name: "stop",
        description:
          "Kill the running program. Always tui_stop a program started with tui_start when done — never leave it running unattended.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "tui", codemode: true },
        execute: async () => run(() => session.stop()),
      })
    })

    return () => {
      try {
        session.dispose()
      } catch {}
    }
  },
})
