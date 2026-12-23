import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SKILL_ID = 'tui-driver';
export const SKILL_NAME = 'tui-driver';
export const SKILL_DESCRIPTION =
  'Drive, test, demo, or screenshot a real terminal UI (TUI) under a PTY with the tui_* tools: start an interactive program, type into it, send keys, read its rendered screen, wait for it to settle, tour screens and modals, capture screenshots, and stop it cleanly. Use when the task involves testing, demoing, or inspecting a TUI/terminal application.';

export function loadSkill() {
  const path = fileURLToPath(new URL('./skill.md', import.meta.url));
  const content = fs.readFileSync(path, 'utf8');
  return {
    id: SKILL_ID,
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    autoinvoke: true,
    path,
    content,
  };
}
