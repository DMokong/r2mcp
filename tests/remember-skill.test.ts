/**
 * trk-q3t0.7 — the bundled remember skill. It loads in Claude Code and Codex,
 * so it must stand on the MCP tools alone and keep the file procedure out of
 * the way in a reference it links to.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = resolve(__dirname, '../skills/remember');
const skill = readFileSync(resolve(DIR, 'SKILL.md'), 'utf-8');
const [, frontmatter, body] = skill.split(/^---$/m);

describe('skills/remember', () => {
  it('has the two frontmatter keys both hosts read, within the description limit', () => {
    expect(frontmatter).toMatch(/^name: remember$/m);
    const description = frontmatter.split(/^description: >-$/m)[1].replace(/\s+/g, ' ').trim();
    expect(description.length).toBeLessThanOrEqual(1024);
    for (const phrase of ['/remember', "don't forget", 'keep in mind', "that's wrong"]) {
      expect(description).toContain(phrase);
    }
  });

  it('is short, with the MCP path in the body and file writes only in the reference', () => {
    expect(body.split('\n').length).toBeLessThan(120);
    expect(body).toContain('operation');
    expect(body).not.toMatch(/preferences\.md|<!-- type:/);
  });

  it('links a reference that exists', () => {
    const links = [...body.matchAll(/\]\((references\/[^)]+)\)/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(existsSync(resolve(DIR, link))).toBe(true);
  });

  it('makes no claim about a SessionEnd hook or a --print-config flag', () => {
    const reference = readFileSync(resolve(DIR, 'references/direct-mode.md'), 'utf-8');
    for (const text of [skill, reference]) {
      expect(text).not.toMatch(/SessionEnd|--print-config/);
    }
  });

  it('undoes with ARCHIVE and a target_id, and keeps the reason with a rejection', () => {
    expect(body).toMatch(/undo[\s\S]{0,400}ARCHIVE[\s\S]{0,200}target_id/i);
    expect(body).toMatch(/Don't X because Y/);
  });
});
