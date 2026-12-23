import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SKILL_ID, SKILL_NAME, SKILL_DESCRIPTION, loadSkill } from '../src/skill.mjs';

test('loadSkill: metadata and file', () => {
  const skill = loadSkill();
  assert.equal(skill.id, SKILL_ID);
  assert.equal(skill.name, SKILL_NAME);
  assert.equal(skill.description, SKILL_DESCRIPTION);
  assert.equal(skill.autoinvoke, true);
  assert.equal(path.isAbsolute(skill.path), true);
  assert.equal(fs.existsSync(skill.path), true);
  assert.equal(skill.content.length > 1500, true);
  assert.equal(skill.content.startsWith('# '), true);
});

test('skill body covers the key tokens', () => {
  const { content } = loadSkill();
  for (const token of ['stableMs', 'tui_stop', 'Ctrl+C', 'cursor', 'freeze', 'resize', 'tui_resize']) {
    assert.equal(content.includes(token), true, `missing ${token}`);
  }
  assert.equal(/enter/i.test(content), true);
});

test('description mentions terminal and tui tools', () => {
  const d = SKILL_DESCRIPTION.toLowerCase();
  assert.equal(d.includes('terminal'), true);
  assert.equal(d.includes('tui_'), true);
});
